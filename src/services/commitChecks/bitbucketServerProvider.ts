// Bitbucket Server / Data Center commit-check provider. Self-hosted Bitbucket has no
// fixed host, so this provider only matches remotes whose host is registered as
// "bitbucket-server" in the HostMap. It reads the global build-status REST endpoint
// (keyed by commit SHA alone) with a Bearer HTTP access token and normalizes the
// result into the shared snapshot shape. HTTP is injected (FetchJson) so it stays
// unit-testable with no network access.

import * as vscode from "vscode";
import type { CommitChecksSnapshot } from "../../types";
import { getErrorMessage } from "../../utils/errors";
import { isCompleteSnapshot } from "../../shared/ci/completion";
import type { EtagStore } from "./etagStore";
import { httpGetJsonWithMeta, type FetchJson, type FetchJsonWithMeta } from "./http";
import { aggregateState, redactSecret, summaryForItems, unavailableSnapshot } from "./normalize";
import { isStatusPage, toStatusItem, type BitbucketStatus } from "./bitbucketShared";
import { NO_CI_CAPABILITIES } from "../../shared/ci/capabilities";
import type { CommitChecksProvider, HostMap, ProviderRepoRef } from "./types";
import { tokenAccountKey, tokenHeaders, type CredentialStore } from "./credentialStore";

/** Page size requested from the Server build-status endpoint. */
const PAGE_LIMIT = 100;
// ponytail: MAX_PAGES guards a pathological isLastPage=false chain; 5 x 100 statuses on a
// single commit is already far past realistic. Raise it only if a real repo exceeds it.
const MAX_PAGES = 5;

interface BitbucketServerRepoRef extends ProviderRepoRef {
    readonly project: string;
    readonly repo: string;
}

// URL parser (exported for unit testing)

/**
 * Parses a self-hosted Bitbucket remote URL against a given host.
 *
 * Self-hosted Bitbucket has no built-in host, so the caller supplies the host
 * (resolved from the HostMap). Supports the HTTPS clone form
 * `https://<host>/scm/<project>/<repo>.git`, the SSH form
 * `ssh://git@<host>[:port]/<project>/<repo>.git`, and the SCP-like form
 * `git@<host>:<project>/<repo>.git`. Only `https`/`ssh` remote schemes are
 * accepted; a plaintext `http://` remote is rejected (SSRF guard) since the API
 * call is always derived as `https://<host>/rest/...`.
 *
 * The build-status REST endpoint is keyed by commit SHA alone, so only the host
 * is needed; the project/repo segments are validated (a bare host is not a repo)
 * but not retained.
 *
 * @param remoteUrl - The raw remote URL string from Git configuration.
 * @param host - The hostname to match against (lowercase-normalized).
 * @returns A repo reference carrying the host, or null when the URL does not
 *   belong to `host` or lacks a project/repo path.
 */
export function parseBitbucketServerUrl(
    remoteUrl: string,
    host: string,
): BitbucketServerRepoRef | null {
    const trimmed = remoteUrl.trim();
    if (!trimmed) return null;

    // SCP-like:  git@<host>:<path>
    const scpMatch = new RegExp(`^git@${escapeRegex(host)}:(.+)$`, "i").exec(trimmed);
    if (scpMatch) {
        return buildRef(host, scpMatch[1]);
    }

    // URL form: only https and ssh schemes are accepted. http is rejected so a
    // plaintext remote can never be turned into an API request (SSRF guard).
    try {
        const url = new URL(trimmed);
        if (url.protocol !== "https:" && url.protocol !== "ssh:") return null;
        if (url.hostname.toLowerCase() !== host.toLowerCase()) return null;
        // Strip the Bitbucket Server `/scm` clone prefix before checking for a repo path.
        const path = url.pathname.replace(/^\/scm\//i, "/");
        return buildRef(host, path);
    } catch {
        return null;
    }
}

/**
 * Builds a Bitbucket Server repo ref from a project/repo path.
 *
 * @param host - The matched Bitbucket Server host.
 * @param rawPath - The path portion of the remote URL, may include `.git`.
 * @returns A repo reference or null when no project/repo pair exists.
 */
function buildRef(host: string, rawPath: string): BitbucketServerRepoRef | null {
    const parts = rawPath
        .replace(/\.git$/i, "")
        .split("/")
        .filter(Boolean);
    if (parts.length !== 2) return null;
    const [project, repo] = parts;
    if (!project || !repo) return null;
    return { host: host.toLowerCase(), project, repo };
}

/**
 * Escapes special regex metacharacters in a literal string.
 *
 * @param str - The string to escape.
 * @returns The escaped string safe for use inside a RegExp constructor.
 */
function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Provider

/**
 * Commit-check provider for self-hosted Bitbucket Server / Data Center.
 *
 * Has no built-in host: it only serves remotes whose host is registered as
 * "bitbucket-server" in the HostMap. Authentication uses an HTTP access token
 * from the CredentialStore sent as `Authorization: Bearer`; when no token is
 * stored the provider returns an "unavailable" snapshot (with a sign-in hint)
 * without fetching. HTTP errors also produce an "unavailable" snapshot whose
 * error message never contains the access token.
 */
export class BitbucketServerProvider implements CommitChecksProvider {
    readonly id = "bitbucket-server" as const;
    /** No CI detail features yet; each flag turns on in the phase that implements it. */
    readonly capabilities = NO_CI_CAPABILITIES;

    /**
     * Creates a BitbucketServerProvider.
     *
     * @param fetchJson - The HTTP boundary; pass `httpGetJson` in production.
     * @param store - The credential store used to retrieve access tokens.
     * @param fetchWithMeta - The HTTP boundary for conditional requests.
     * @param etags - The window's conditional-request store; reads of a commit that was still
     *   running when last read send `If-None-Match` through `fetchWithMeta`. None: no ETags.
     */
    constructor(
        private readonly fetchJson: FetchJson,
        private readonly store: CredentialStore,
        private readonly fetchWithMeta: FetchJsonWithMeta = httpGetJsonWithMeta,
        private readonly etags?: EtagStore,
    ) {}

    /**
     * Returns a repo reference when a HostMap-registered Server host serves the remote.
     *
     * Self-hosted Bitbucket has no built-in host, so only hosts mapped to
     * "bitbucket-server" in the HostMap are tried.
     *
     * @param remoteUrl - The raw remote URL.
     * @param hostMap - Extension-configured map of hostname → provider id.
     * @returns A repo reference carrying the host, or null.
     */
    match(remoteUrl: string, hostMap: HostMap): ProviderRepoRef | null {
        for (const [host, providerId] of Object.entries(hostMap)) {
            if (providerId !== "bitbucket-server") continue;
            const ref = parseBitbucketServerUrl(remoteUrl, host);
            if (ref) return ref;
        }
        return null;
    }

    /** Returns a stable repository cache key for a parsed Bitbucket Server remote. */
    keyFor(ref: ProviderRepoRef): string {
        const { host, project, repo } = ref as BitbucketServerRepoRef;
        return `bitbucket-server:${host.toLowerCase()}:${project.toLowerCase()}/${repo.toLowerCase()}`;
    }

    /** The host's API origin, whose request-gate bucket this repository's requests use. */
    apiUrl(ref: ProviderRepoRef): string {
        return `https://${ref.host}`;
    }

    /** Fingerprint of the token stored for the host; never the token. */
    accountKey(ref: ProviderRepoRef): Promise<string> {
        return tokenAccountKey(() => this.store.get(ref.host));
    }

    /**
     * Fetches commit build statuses from the Bitbucket Server API and returns a snapshot.
     *
     * Returns state "unavailable" (without fetching) when no token is stored for the
     * host; the error message invites the user to sign in. Returns state "unavailable"
     * on HTTP or network errors; the error message will not contain the access token.
     * Returns state "none" for empty or malformed responses. Follows pagination up to
     * MAX_PAGES. Must not throw.
     *
     * @param ref - The repository reference produced by `match`.
     * @param hash - The full commit SHA to fetch statuses for.
     * @returns A CommitChecksSnapshot.
     */
    async getChecks(ref: ProviderRepoRef, hash: string): Promise<CommitChecksSnapshot> {
        const { host } = ref;

        let token: string | undefined;
        try {
            token = await this.store.get(host);
        } catch (err) {
            return unavailableSnapshot(hash, getErrorMessage(err));
        }
        if (!token) {
            return unavailableSnapshot(
                hash,
                vscode.l10n.t("Sign in to {host} to view commit checks.", { host }),
                host,
            );
        }

        // Bitbucket Server / Data Center uses HTTP access tokens sent as a Bearer header.
        const headers = tokenHeaders(token, { Authorization: `Bearer ${token}` });
        // The build-status endpoint is keyed by host and commit alone, and so is its state.
        const commitKey = `bitbucket-server:${host.toLowerCase()}@${hash}`;

        let rows: BitbucketStatus[];
        let truncated: boolean;
        try {
            ({ rows, truncated } = await this.fetchAllPages(
                host,
                hash,
                headers,
                this.etags?.forCommit(commitKey),
            ));
        } catch (err) {
            const message = getErrorMessage(err);
            if (/\bHTTP (401|403)\b/i.test(message)) {
                return unavailableSnapshot(
                    hash,
                    vscode.l10n.t("Sign in to {host} to view commit checks.", { host }),
                    host,
                );
            }
            // getErrorMessage redacts URL-embedded credentials; redactSecret strips the
            // stored token in case a transport error echoed the Authorization header.
            return unavailableSnapshot(hash, redactSecret(message, token));
        }

        // The Server build-status endpoint returns build statuses only (no review bots),
        // so every value is aggregated; an allowlist would silently hide real failures.
        const items = rows.map(toStatusItem);
        const state = aggregateState(items);
        const snapshot: CommitChecksSnapshot = {
            hash,
            state,
            summary: summaryForItems(items, state),
            items,
            ...(truncated ? { partial: true } : {}),
        };
        // A partial snapshot is never persisted, so it is read again at every poll: it stays
        // on conditional requests like an unfinished one.
        this.etags?.noteCommit(commitKey, isCompleteSnapshot(snapshot) && !snapshot.partial);
        return snapshot;
    }

    /**
     * Follows Bitbucket Server offset pagination, accumulating build statuses.
     *
     * The build-status endpoint is global (keyed by commit SHA alone; no project/repo).
     * Starts at offset 0 and follows `nextPageStart` while `isLastPage` is false, stopping
     * at the first non-page response, when the page reports it is the last, or when
     * MAX_PAGES is reached (a runaway-chain guard). A status on a later page must not be
     * dropped silently — it could be the one failing build. Headers are reused per page.
     *
     * @param host - The Bitbucket Server host.
     * @param hash - The full commit SHA.
     * @param headers - The auth headers to send on every page request.
     * @param conditional - The conditional-request store, for a commit still running at its
     *   last read; `nextPageStart` is in the body, so a 304's stored body keeps it.
     * @returns All status rows gathered across the fetched pages, and whether a page was left
     *   unread (the bound was hit, or a page was not a status page).
     */
    private async fetchAllPages(
        host: string,
        hash: string,
        headers: Record<string, string>,
        conditional: EtagStore | undefined,
    ): Promise<{ rows: BitbucketStatus[]; truncated: boolean }> {
        const base = `https://${host}/rest/build-status/1.0/commits/${encodeURIComponent(hash)}`;
        const rows: BitbucketStatus[] = [];
        let start: number | undefined = 0;
        for (let page = 0; start !== undefined && page < MAX_PAGES; page++) {
            const url = `${base}?limit=${PAGE_LIMIT}&start=${start}`;
            // Pagination is token-driven: each request determines the next page start.
            // react-doctor-disable-next-line react-doctor/async-await-in-loop
            const raw: unknown = conditional
                ? (await this.fetchWithMeta(url, headers, conditional)).body
                : await this.fetchJson(url, headers);
            if (!isStatusPage(raw)) break;
            rows.push(...raw.values);
            if (raw.isLastPage === true) {
                start = undefined;
            } else if (raw.isLastPage === false && typeof raw.nextPageStart === "number") {
                start = raw.nextPageStart;
            } else {
                // A page that is not the last but names no next start, or whose last-page marker
                // is not true or false, leaves the rest unread (#438).
                return { rows, truncated: true };
            }
        }
        return { rows, truncated: start !== undefined };
    }
}
