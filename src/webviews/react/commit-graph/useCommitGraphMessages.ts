// Owns the CommitGraphPanel window-message bridge for extension-host events.
// The hook stays separate from render logic so the root component remains small.
// It preserves the existing VS Code webview message contract without changing dispatch behavior.

import { useEffect, useLayoutEffect, useRef } from "react";
import type React from "react";
import type { CommitGraphInbound } from "../../protocol/commitGraphTypes";
import { retireCiBisect } from "../commit-info/checks/ciBisect";
import { openChecksTab } from "../commit-info/checks/checksTabState";
import type { CommitGraphPanelAction } from "./types";
import type { VsCodeApi } from "../shared/vscodeApi";
import { selectsFirstCommit } from "./commitSelection";

/**
 * Subscribes to extension-host commit graph messages and dispatches panel state updates.
 *
 * `loadingMore` remains caller-owned because the root component also controls pagination requests.
 */
export function useCommitGraphMessages(params: {
    vscode: VsCodeApi;
    dispatch: React.Dispatch<CommitGraphPanelAction>;
    sendReady: boolean;
    loadingMore: React.MutableRefObject<boolean>;
    selectedHash: string | null;
    /** Repository the Checks tab shows; an `openChecksTab` message for another one is dropped. */
    ciRepoKey?: string;
    setViewVisible: (visible: boolean) => void;
    onShowRebaseDialog: (dialog: Extract<CommitGraphInbound, { type: "showRebaseDialog" }>) => void;
    onShowReviewPrompt: (requestId: string) => void;
}): void {
    const {
        vscode,
        dispatch,
        sendReady,
        loadingMore,
        selectedHash,
        ciRepoKey,
        setViewVisible,
        onShowRebaseDialog,
        onShowReviewPrompt,
    } = params;
    const selectedHashRef = useRef<string | null>(selectedHash);
    const ciRepoKeyRef = useRef(ciRepoKey);
    // An Open Checks request received before any repository is known waits for the next detail
    // or cleared detail, whose repository decides whether it applies (as in CommitInfoApp).
    const heldChecksRef = useRef<{ repoKey: string; hash: string } | undefined>(undefined);
    const selectFirstOnNextLoadRef = useRef(false);
    /** The repository the selected commit was chosen in. */
    const selectionRepoKeyRef = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        selectedHashRef.current = selectedHash;
        ciRepoKeyRef.current = ciRepoKey;
    }, [selectedHash, ciRepoKey]);
    // Held in a ref for the same reason as `selectedHashRef`: this effect owns the single
    // `ready` post and the window subscription, so its dependency list must stay fixed. Naming
    // the callback as a dependency would re-post `ready` and re-subscribe whenever a host
    // re-created it.
    const onShowRebaseDialogRef = useRef(onShowRebaseDialog);
    const onShowReviewPromptRef = useRef(onShowReviewPrompt);
    useLayoutEffect(() => {
        onShowRebaseDialogRef.current = onShowRebaseDialog;
        onShowReviewPromptRef.current = onShowReviewPrompt;
    }, [onShowRebaseDialog, onShowReviewPrompt]);

    useEffect(() => {
        if (sendReady) {
            vscode.postMessage({ type: "ready" });
        }

        const handler = (event: MessageEvent<CommitGraphInbound>) => {
            const data = event.data;
            if (
                !data ||
                typeof data !== "object" ||
                typeof (data as { type?: unknown }).type !== "string"
            ) {
                return;
            }
            const showChecks = (hash: string): void => {
                if (hash !== selectedHashRef.current) {
                    selectedHashRef.current = hash;
                    dispatch({ type: "selectCommit", hash });
                    vscode.postMessage({
                        type: "selectCommit",
                        hash,
                        repositoryRoot: ciRepoKeyRef.current,
                    });
                }
                openChecksTab();
            };
            // A detail or a cleared detail names the repository now shown; a held request for it
            // opens, one for another repository is dropped.
            const adoptCiRepoKey = (repoKey: string | undefined): void => {
                ciRepoKeyRef.current = repoKey;
                const held = heldChecksRef.current;
                heldChecksRef.current = undefined;
                if (held && held.repoKey === repoKey) showChecks(held.hash);
            };
            switch (data.type) {
                case "loadCommits": {
                    loadingMore.current = false;
                    const forceFirstCommit = selectsFirstCommit(
                        data,
                        selectFirstOnNextLoadRef.current,
                        selectionRepoKeyRef.current,
                    );
                    const previousSelectedHash = selectedHashRef.current;
                    const firstCommitHash = data.commits[0]?.hash ?? null;
                    // Only a change of branch or repository may move the selection on its own: a
                    // refresh keeps the hash already selected, even when this page no longer lists
                    // it (#246).
                    const nextSelectedHash = forceFirstCommit
                        ? firstCommitHash
                        : (previousSelectedHash ??
                          (!data.append ? firstCommitHash : previousSelectedHash));
                    if (!data.append) {
                        selectFirstOnNextLoadRef.current = false;
                        selectionRepoKeyRef.current = data.repoKey;
                    }
                    selectedHashRef.current = nextSelectedHash;
                    dispatch({
                        type: "loadCommits",
                        commits: data.commits,
                        append: Boolean(data.append),
                        hasMore: data.hasMore,
                        selectedHash: nextSelectedHash,
                        unpushedHashes: data.unpushedHashes,
                        repoKey: data.repoKey,
                    });
                    if (
                        !data.append &&
                        nextSelectedHash !== null &&
                        (forceFirstCommit || nextSelectedHash !== previousSelectedHash)
                    ) {
                        vscode.postMessage({
                            type: "selectCommit",
                            hash: nextSelectedHash,
                            repositoryRoot: data.repoKey,
                        });
                    }
                    break;
                }
                case "setBranches":
                    dispatch({
                        type: "setBranches",
                        branches: data.branches,
                        worktrees: data.worktrees,
                        repoKey: data.repoKey,
                        folderIcon: data.folderIcon,
                        folderExpandedIcon: data.folderExpandedIcon,
                        folderIconsByName: data.folderIconsByName,
                        iconFonts: data.iconFonts,
                        commitChecksEnabled: data.commitChecksEnabled,
                        showCiColumn: data.showCiColumn,
                    });
                    break;
                case "setSelectedBranch":
                    selectFirstOnNextLoadRef.current = true;
                    dispatch({ type: "setSelectedBranch", branch: data.branch ?? null });
                    break;
                case "setFilterText":
                    dispatch({ type: "setFilterText", text: data.text });
                    break;
                case "logFilters":
                    // New filters start a first page, which replaces a page still loading.
                    if (data.reloads) loadingMore.current = false;
                    dispatch({ type: "setLogFilters", filters: data.filters, epoch: data.epoch });
                    break;
                case "setCompare":
                    // Opening, swapping or closing a comparison replaces the rows, like a
                    // branch change; a count update alone keeps the selection.
                    if (data.reloads) selectFirstOnNextLoadRef.current = true;
                    dispatch({
                        type: "setCompare",
                        compare: data.compare,
                        reloads: data.reloads,
                        repoKey: data.repoKey,
                    });
                    break;
                case "setCommitDetail":
                    // Every commit list receives the detail another list selected; ring that row.
                    selectedHashRef.current = data.detail.hash;
                    selectionRepoKeyRef.current = data.ciRepoKey;
                    dispatch({ type: "selectCommit", hash: data.detail.hash });
                    dispatch({
                        type: "setCommitDetail",
                        detail: data.detail,
                        folderIcon: data.folderIcon,
                        folderExpandedIcon: data.folderExpandedIcon,
                        folderIconsByName: data.folderIconsByName,
                        iconFonts: data.iconFonts,
                        ciRepoKey: data.ciRepoKey,
                    });
                    adoptCiRepoKey(data.ciRepoKey);
                    break;
                case "clearCommitDetail":
                    // The host ended the run of the repository it left; a Checks tab that is not
                    // mounted cannot retire it, and coming back would show it again.
                    if (data.ciRepoKey !== undefined) retireCiBisect(data.ciRepoKey);
                    dispatch({
                        type: "clearCommitDetail",
                        loading: data.loading ?? false,
                        ciRepoKey: data.ciRepoKey,
                    });
                    // Read now, not on the next render: a request can follow before React re-renders.
                    if (data.ciRepoKey !== undefined) adoptCiRepoKey(data.ciRepoKey);
                    break;
                case "setCommitChecks":
                    dispatch({ type: "setCommitChecks", snapshot: data.snapshot });
                    break;
                case "setViewVisibility":
                    setViewVisible(data.visible);
                    break;
                case "showRebaseDialog":
                    onShowRebaseDialogRef.current(data);
                    break;
                case "showReviewPrompt":
                    onShowReviewPromptRef.current(data.requestId);
                    break;
                case "openChecksTab":
                    if (ciRepoKeyRef.current === undefined) {
                        heldChecksRef.current = { repoKey: data.repoKey, hash: data.hash };
                        break;
                    }
                    if (data.repoKey === ciRepoKeyRef.current) showChecks(data.hash);
                    break;
                case "loadError":
                    selectFirstOnNextLoadRef.current = false;
                    dispatch({ type: "loadError", clearCommits: !loadingMore.current });
                    loadingMore.current = false;
                    console.error("[IntelliGit] Load error:", data.message);
                    break;
                case "error":
                    console.error("[IntelliGit] Extension error:", data);
                    break;
            }
        };

        window.addEventListener("message", handler);
        return () => window.removeEventListener("message", handler);
        // Keep the original root effect subscription lifetime; dispatch and loadingMore are stable.
        // react-doctor-disable-next-line react-doctor/exhaustive-deps
    }, [sendReady, vscode]); // eslint-disable-line react-hooks/exhaustive-deps
}
