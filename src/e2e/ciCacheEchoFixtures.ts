// Values the CI cache slow-echo probe (src/e2e/ciCacheEcho.ts) saves through the real CI stores.
// Each passes its store's own guard: a no-check snapshot read in full, and a complete, fully
// covered detail. A separate module so a unit test can swap in a value a store refuses.

import type { CommitChecksSnapshot, CommitCiDetailData } from "../types";

/** A no-check snapshot the snapshot store saves; its hash names the probe write. */
export function noneSnapshot(tag: string, name: string): CommitChecksSnapshot {
    return { hash: `${tag}:${name}`, state: "none", summary: "none", items: [] };
}

/** A complete, fully covered detail the detail store saves; its hash names the probe write. */
export function completeDetail(tag: string, name: string): CommitCiDetailData {
    return {
        hash: `${tag}:${name}`,
        provider: "github",
        complete: true,
        outcome: "success",
        runs: [],
        runsCoverage: "full",
        otherChecks: [],
        otherChecksCoverage: "full",
    };
}
