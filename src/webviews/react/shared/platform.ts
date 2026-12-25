/**
 * Whether the webview runs on macOS, where JetBrains-style shortcuts use Command and the
 * Delete key is labeled ⌫. Webviews cannot read VS Code's `isMac` context, so this reads
 * the same navigator fields the host's Chromium reports.
 */
export const isMacWebview: boolean =
    typeof navigator !== "undefined" && /mac/i.test(navigator.userAgent + navigator.platform);
