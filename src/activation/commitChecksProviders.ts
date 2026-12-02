import * as vscode from "vscode";
import { BitbucketCloudProvider } from "../services/commitChecks/bitbucketCloudProvider";
import { BitbucketServerProvider } from "../services/commitChecks/bitbucketServerProvider";
import type { CiGenerations } from "../services/commitChecks/ciGenerations";
import type { CredentialStore } from "../services/commitChecks/credentialStore";
import { EtagStore } from "../services/commitChecks/etagStore";
import { GitHubProvider } from "../services/commitChecks/githubProvider";
import { GitLabProvider } from "../services/commitChecks/gitlabProvider";
import {
    createHttpGetJson,
    createHttpRequestJson,
    downloadCiLog,
    type DownloadCiLog,
    type FetchJson,
    RequestNotSentError,
    type WriteJson,
} from "../services/commitChecks/http";
import {
    type CommitChecksRequestGateRegistry,
    credentialOf,
    gatedFetchWithMeta,
} from "../services/commitChecks/requestGate";
import type { CommitChecksProvider, ProviderId } from "../services/commitChecks/types";

/**
 * The docs section on tokens that can re-run or cancel CI, under the extension's own repository
 * as its manifest names it. `HEAD` follows the repository's default branch.
 *
 * @param packageJSON - The extension's manifest.
 * @param section - The README section's anchor; another one links another section.
 * @returns Undefined when the manifest names no GitHub repository, so no link is shown.
 */
export function writeActionsHelpUrl(
    packageJSON: unknown,
    section = "write-actions",
): string | undefined {
    const repository = (packageJSON as { repository?: unknown } | undefined)?.repository;
    const url =
        typeof repository === "string" ? repository : (repository as { url?: unknown })?.url;
    if (typeof url !== "string") return undefined;
    const base = /^(?:git\+)?(https:\/\/github\.com\/[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
        url,
    )?.[1];
    return base && `${base}/blob/HEAD/docs/commit-checks/README.md#${section}`;
}

/**
 * Builds every commit-check provider with each of its requests sent through the shared gate.
 *
 * @param requestGateRegistry - The gate every provider's requests run through.
 * @param credentialStore - Tokens for the providers that read them from the store.
 * @param ciCdPattern - The user's CI/CD check-name pattern, if any.
 * @param generations - Its auth generation keys the window's conditional-request store, so a
 *   sign-in change never reuses a body read with another token.
 * @param pipelineScopeHelpUrl - The docs section a Bitbucket Cloud token without the
 *   `pipeline` scope is pointed to; none shows the hint without a link.
 */
export function createCommitChecksProviders(
    requestGateRegistry: CommitChecksRequestGateRegistry,
    credentialStore: CredentialStore,
    ciCdPattern: RegExp | undefined,
    generations: CiGenerations,
    pipelineScopeHelpUrl?: string,
): readonly CommitChecksProvider[] {
    const etags = new EtagStore(() => generations.capture("").authGeneration);
    const fetchFor =
        (providerId: ProviderId): FetchJson =>
        (url, headers) =>
            requestGateRegistry.run(
                providerId,
                url,
                (generation) => {
                    const fetchJson = createHttpGetJson((response) => {
                        requestGateRegistry.observeResponse(providerId, response, generation);
                    });
                    return fetchJson(url, headers);
                },
                credentialOf(headers),
            );
    const downloadFor =
        (providerId: ProviderId): DownloadCiLog =>
        (url, headers, signal, credentialScope, credentialHeaders, beforeCredentialedHop) => {
            const asked = generations.capture("");
            // A sign-in change since the download began (its wait in the gate included), even one
            // back to the same account, retires the token.
            const requireSignIn = () => {
                if (!generations.isCurrent(asked, "")) {
                    throw new RequestNotSentError(
                        "The sign-in changed before the request was sent.",
                        true,
                    );
                }
            };
            return requestGateRegistry.run(
                providerId,
                url,
                () =>
                    downloadCiLog(
                        url,
                        headers,
                        signal,
                        credentialScope,
                        credentialHeaders,
                        async () => {
                            requireSignIn();
                            await beforeCredentialedHop?.();
                            // The provider's own check reads the session: a change during it counts.
                            requireSignIn();
                        },
                    ),
                credentialOf(headers),
            );
        };
    const writeFor =
        (providerId: ProviderId): WriteJson =>
        (method, url, headers, body, beforeSend) => {
            const asked = generations.capture("");
            // The headers hold the token read before the request queued: a sign-in change while it
            // waited for admission, or while the caller's checks ran, must not send it anywhere.
            const requireSignIn = () => {
                if (!generations.isCurrent(asked, "")) {
                    throw new RequestNotSentError(
                        "The sign-in changed before the request was sent.",
                        true,
                    );
                }
            };
            return requestGateRegistry.run(
                providerId,
                url,
                async (generation) => {
                    requireSignIn();
                    // Admitted, so no cooldown refused it: only now is the fence written and the
                    // caller's repository and provider checks run, after any wait in the queue.
                    // Its own re-reads (is the pipeline still the one shown) share this slot.
                    await requestGateRegistry.holding(providerId, url, async () => beforeSend?.());
                    requireSignIn();
                    // Admitted again: the checks' own reads, or any other answer meanwhile, may have
                    // started a cooldown.
                    if (requestGateRegistry.cooldownEnd(providerId, url) > 0) {
                        throw new RequestNotSentError(
                            vscode.l10n.t(
                                "Commit-check requests are temporarily paused due to rate limiting.",
                            ),
                            false,
                        );
                    }
                    return createHttpRequestJson((response) => {
                        requestGateRegistry.observeResponse(providerId, response, generation);
                    })(method, url, headers, body);
                },
                credentialOf(headers),
            );
        };
    return [
        new GitHubProvider(
            fetchFor("github"),
            ciCdPattern,
            gatedFetchWithMeta(requestGateRegistry, "github"),
            (url) => requestGateRegistry.cooldownEnd("github", url),
            etags,
            downloadFor("github"),
            writeFor("github"),
        ),
        new GitLabProvider(
            fetchFor("gitlab"),
            credentialStore,
            ciCdPattern,
            gatedFetchWithMeta(requestGateRegistry, "gitlab"),
            (url) => requestGateRegistry.cooldownEnd("gitlab", url),
            etags,
            downloadFor("gitlab"),
            writeFor("gitlab"),
        ),
        new BitbucketCloudProvider(
            fetchFor("bitbucket-cloud"),
            credentialStore,
            gatedFetchWithMeta(requestGateRegistry, "bitbucket-cloud"),
            etags,
            (url) => requestGateRegistry.cooldownEnd("bitbucket-cloud", url),
            downloadFor("bitbucket-cloud"),
            writeFor("bitbucket-cloud"),
            pipelineScopeHelpUrl,
        ),
        new BitbucketServerProvider(
            fetchFor("bitbucket-server"),
            credentialStore,
            gatedFetchWithMeta(requestGateRegistry, "bitbucket-server"),
            etags,
        ),
    ];
}
