// The one place the CI caches' memento scope is chosen. Production's three CI stores and the
// E2E slow-echo probe (src/e2e/ciCacheEcho.ts) both go through it, so the probe's spec always
// tests the scope production uses.

import type * as vscode from "vscode";

/**
 * Returns the memento the CI caches (snapshots, details and usual durations) are kept in.
 *
 * @param context - The extension context whose memento holds the CI caches.
 */
export function ciCacheState(
    context: Pick<vscode.ExtensionContext, "globalState">,
): vscode.Memento {
    return context.globalState;
}
