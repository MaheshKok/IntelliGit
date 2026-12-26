// Plain data shared by the Push dialog's Git layer, host panel and webview protocol.

/**
 * Which tags a push sends along with the branch: none, the annotated tags reachable from the
 * pushed commits (`--follow-tags`, JetBrains' "Current branch"), or every local tag (`--tags`).
 */
export type PushTagMode = "none" | "follow" | "all";

/** Every tag mode, in the order the dialog offers them. */
export const PUSH_TAG_MODES: readonly PushTagMode[] = ["none", "follow", "all"];
