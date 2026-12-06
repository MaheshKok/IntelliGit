// E2E-only CI fixture. A spec seeds one CI detail into a workspaceState key the control channel
// allowlists, and every commit then reports it (or its own, under `details`), so the Checks
// tab renders without a CI provider or network. Read only while the E2E control channel is active (its three-gate
// check), so a shipped install never serves it.

import type * as vscode from "vscode";
import { NO_CI_CAPABILITIES, type ProviderCiCapabilities } from "../shared/ci/capabilities";
import type { CiAnnotation } from "../services/commitChecks/types";
import { isCommitCiDetailData } from "../shared/ci/persistedShape";
import type { CommitCiDetailData } from "../types";
import { isE2eControlChannelActive } from "./activationState";

/** The workspaceState key a spec seeds with `{ detail, capabilities }`. */
export const E2E_CI_FIXTURE_KEY = "intelligit.e2e.ciFixture";

/** A seeded CI detail, stamped with the commit it is served for. */
export interface E2eCiFixture {
    detail: CommitCiDetailData;
    capabilities: ProviderCiCapabilities;
    /** Check-run id to its annotations, fields as GitHub's normalized ones. */
    annotations?: Record<string, CiAnnotation[]>;
}

/**
 * The seeded CI detail for a commit, or undefined outside an E2E run or when nothing is seeded.
 *
 * @param memento - The extension's workspaceState.
 * @param hash - The commit the caller asks about; the fixture is served for every commit.
 * @throws When a spec seeded something that is not a CI detail, or left out a capability flag,
 *   so the spec fails loudly.
 */
export function readE2eCiFixture(
    memento: Pick<vscode.Memento, "get">,
    hash: string,
): E2eCiFixture | undefined {
    if (!isE2eControlChannelActive()) return undefined;
    const seeded = memento.get<unknown>(E2E_CI_FIXTURE_KEY);
    if (seeded === undefined || seeded === null) return undefined;
    const { detail, details, capabilities, annotations } = seeded as {
        detail?: unknown;
        details?: unknown;
        capabilities?: unknown;
        annotations?: unknown;
    };
    if (
        annotations !== undefined &&
        (typeof annotations !== "object" ||
            annotations === null ||
            !Object.values(annotations).every(Array.isArray))
    ) {
        throw new Error(
            `The seeded ${E2E_CI_FIXTURE_KEY} annotations are not check runs mapped to lists.`,
        );
    }
    // `details` (commit hash to detail) seeds one commit apart from the shared `detail`.
    if (details !== undefined && (typeof details !== "object" || details === null)) {
        throw new Error(
            `The seeded ${E2E_CI_FIXTURE_KEY} details are not commits mapped to details.`,
        );
    }
    const own = (details as Record<string, unknown> | undefined)?.[hash] ?? detail;
    const stamped = typeof own === "object" && own !== null ? { ...own, hash } : own;
    if (!isCommitCiDetailData(stamped)) {
        throw new Error(`The seeded ${E2E_CI_FIXTURE_KEY} value is not a CI detail.`);
    }
    // Every flag must be seeded: a missing one would silently read as "off".
    const seededFlags = (typeof capabilities === "object" ? capabilities : null) as Record<
        string,
        unknown
    > | null;
    for (const flag of Object.keys(NO_CI_CAPABILITIES)) {
        if (typeof seededFlags?.[flag] !== "boolean") {
            throw new Error(
                `The seeded ${E2E_CI_FIXTURE_KEY} value has no boolean "${flag}" capability.`,
            );
        }
    }
    return {
        detail: stamped as CommitCiDetailData,
        capabilities: seededFlags as unknown as ProviderCiCapabilities,
        ...(annotations !== undefined && {
            annotations: annotations as Record<string, CiAnnotation[]>,
        }),
    };
}

/**
 * The seeded log text of a job (`logs`, job id to text, beside the detail), or undefined
 * outside an E2E run or when that job has no seeded log.
 *
 * @param memento - The extension's workspaceState.
 * @param jobId - The job whose log is asked for.
 * @throws When the seeded logs are not job ids mapped to text.
 */
export function readE2eCiFixtureLog(
    memento: Pick<vscode.Memento, "get">,
    jobId: string,
): string | undefined {
    if (!isE2eControlChannelActive()) return undefined;
    const logs = (memento.get<unknown>(E2E_CI_FIXTURE_KEY) as { logs?: unknown } | undefined)?.logs;
    if (logs === undefined) return undefined;
    const text =
        typeof logs === "object" && logs !== null ? (logs as Record<string, unknown>)[jobId] : 0;
    if (text !== undefined && typeof text !== "string") {
        throw new Error(`The seeded ${E2E_CI_FIXTURE_KEY} logs are not job ids mapped to text.`);
    }
    return text;
}
