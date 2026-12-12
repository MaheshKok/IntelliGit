// The one place the CI caches' memento scope is chosen. Production's three CI stores and the
// E2E slow-echo probe (src/e2e/ciCacheEcho.ts) both go through it, so the probe's spec always
// tests the scope production uses.

import type * as vscode from "vscode";
import { STORE_KEY as USUAL_DURATIONS_KEY } from "./ciTiming";
import { DEFAULT_STORAGE_KEY as DETAIL_CACHE_KEY } from "./detailPersistentCache";
import { DEFAULT_STORAGE_KEY as SNAPSHOT_CACHE_KEY } from "./persistentCache";

/**
 * Returns the memento the CI caches (snapshots, details and usual durations) are kept in.
 *
 * @param context - The extension context whose memento holds the CI caches.
 */
export function ciCacheState(
    context: Pick<vscode.ExtensionContext, "workspaceState">,
): vscode.Memento {
    // VS Code never echoes workspaceState back over newer writes, as it does globalState.
    return context.workspaceState;
}

/**
 * Deletes the CI payloads older versions kept in globalState, each only while present, so once
 * they are gone it writes nothing. A delete that fails is left for the next activation.
 *
 * @param globalState - The extension's (write-queued) globalState.
 */
export async function deleteGlobalCiCaches(
    globalState: Pick<vscode.Memento, "get" | "update">,
): Promise<void> {
    // The generation and epoch markers stay: an old-version window still open keeps its clear
    // ordering only while they exist.
    for (const key of [SNAPSHOT_CACHE_KEY, DETAIL_CACHE_KEY, USUAL_DURATIONS_KEY]) {
        try {
            if (globalState.get(key) !== undefined) await globalState.update(key, undefined);
        } catch {
            // Left for the next activation.
        }
    }
}
