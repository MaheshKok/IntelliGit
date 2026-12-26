// Compact commit graph for the commit panel. Reuses the same CommitList
// component as the middle panel — same graph rendering, same tooltips,
// same virtual scrolling. Keeps its own state management to match the
// extension-host message contract.

import React, {
    useEffect,
    useLayoutEffect,
    useCallback,
    useMemo,
    useRef,
    useReducer,
    useState,
} from "react";
import { CommitList, type CompareVersionsRequest } from "./CommitList";
import type { Branch, Commit, CommitChecksSnapshot } from "../../types";
import type {
    CommitAction,
    CommitGraphInbound,
    CommitGraphOutbound,
    RebaseTodoEntry,
} from "../protocol/commitGraphTypes";
import type { CiLoadedCommit } from "../protocol/commitCiMessages";
import type { OutboundMessage as CommitPanelOutbound } from "./commit-panel/types";
import type { VsCodeApi } from "./shared/vscodeApi";
import { selectsFirstCommit } from "./commit-graph/commitSelection";
import { RebaseDialog } from "./shared/components/RebaseDialog/RebaseDialog";

interface Props {
    vscode: VsCodeApi<CommitGraphOutbound | CommitPanelOutbound, Record<string, unknown>>;
    stateKeyPrefix?: string;
    sendReady?: boolean;
}

type RebaseDialogMessage = Extract<CommitGraphInbound, { type: "showRebaseDialog" }>;

type CommitChecksValue = CommitChecksSnapshot | "loading";

interface NativeCommitGraphState {
    commits: Commit[];
    branches: Branch[];
    selectedHash: string | null;
    selectedBranch: string | null;
    hasMore: boolean;
    filterText: string;
    unpushedHashes: Set<string>;
    commitChecks: Map<string, CommitChecksValue>;
    commitChecksEnabled: boolean;
    showCiColumn: boolean;
    /**
     * The repository of the rows shown, from the last replacing page; the list hands it back with a
     * click from a menu, as it stood when that menu opened.
     */
    repoKey?: string;
}

type NativeCommitGraphAction =
    | {
          type: "loadCommits";
          commits: Commit[];
          append: boolean;
          hasMore: boolean;
          selectedHash: string | null;
          unpushedHashes?: string[];
          repoKey?: string;
      }
    | { type: "setSelectedBranch"; branch: string | null }
    | {
          type: "setBranches";
          branches: Branch[];
          commitChecksEnabled?: boolean;
          showCiColumn?: boolean;
      }
    | { type: "loadError"; clearCommits: boolean }
    | { type: "setCommitChecks"; snapshot: CommitChecksSnapshot }
    | { type: "markCommitChecksLoading"; hash: string }
    | { type: "selectCommit"; hash: string }
    | { type: "setFilterText"; text: string };

const initialNativeCommitGraphState: NativeCommitGraphState = {
    commits: [],
    branches: [],
    selectedHash: null,
    selectedBranch: null,
    hasMore: false,
    filterText: "",
    unpushedHashes: new Set(),
    commitChecks: new Map(),
    commitChecksEnabled: true,
    showCiColumn: false,
};

function nativeCommitGraphReducer(
    state: NativeCommitGraphState,
    action: NativeCommitGraphAction,
): NativeCommitGraphState {
    switch (action.type) {
        case "loadCommits":
            return {
                ...state,
                commits: action.append ? [...state.commits, ...action.commits] : action.commits,
                selectedHash: action.selectedHash,
                hasMore: action.hasMore,
                unpushedHashes: new Set(action.unpushedHashes ?? []),
                repoKey: action.append ? state.repoKey : action.repoKey,
                // The list asks for the badges of its visible commits with every new page.
                commitChecks:
                    action.append || action.repoKey === state.repoKey
                        ? state.commitChecks
                        : new Map<string, CommitChecksValue>(),
            };
        case "setSelectedBranch":
            return { ...state, selectedBranch: action.branch };
        case "setBranches":
            return {
                ...state,
                branches: action.branches,
                commitChecksEnabled: action.commitChecksEnabled ?? true,
                showCiColumn: action.showCiColumn === true,
            };
        case "loadError":
            return {
                ...state,
                commits: action.clearCommits ? [] : state.commits,
                hasMore: false,
            };
        case "setCommitChecks": {
            const next = new Map(state.commitChecks);
            next.set(action.snapshot.hash, action.snapshot);
            return { ...state, commitChecks: next };
        }
        case "markCommitChecksLoading": {
            if (state.commitChecks.get(action.hash) !== undefined) return state;
            const next = new Map(state.commitChecks);
            next.set(action.hash, "loading");
            return { ...state, commitChecks: next };
        }
        case "selectCommit":
            return { ...state, selectedHash: action.hash };
        case "setFilterText":
            return { ...state, filterText: action.text };
        default: {
            const exhaustive: never = action;
            return exhaustive;
        }
    }
}

/**
 * Hosts the compact graph used by sidebar and commit-panel contexts, preserving
 * the extension-host commit graph message protocol while hiding branch and detail columns.
 */
export function NativeCommitGraph({
    vscode,
    stateKeyPrefix: _stateKeyPrefix = "",
    sendReady = true,
}: Props): React.ReactElement {
    const [state, dispatch] = useReducer(nativeCommitGraphReducer, initialNativeCommitGraphState);
    const {
        commits,
        branches,
        selectedHash,
        selectedBranch,
        hasMore,
        filterText,
        unpushedHashes,
        commitChecks,
        commitChecksEnabled,
        showCiColumn,
        repoKey,
    } = state;
    const [isViewVisible, setIsViewVisible] = useState(true);
    const [rebaseDialog, setRebaseDialog] = useState<RebaseDialogMessage | null>(null);
    const rebaseDialogRef = useRef<RebaseDialogMessage | null>(null);
    const loadingMore = useRef(false);
    const selectedHashRef = useRef<string | null>(selectedHash);
    const selectFirstOnNextLoadRef = useRef(false);
    /** The repository the selected commit was chosen in. */
    const selectionRepoKeyRef = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        selectedHashRef.current = selectedHash;
    }, [selectedHash]);
    const currentBranch = useMemo(
        () => branches.find((branch) => branch.isCurrent && !branch.isRemote),
        [branches],
    );
    const currentBranchName = currentBranch?.name ?? null;
    const currentBranchHeadHash = currentBranch?.hash ?? null;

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
                case "setSelectedBranch":
                    selectFirstOnNextLoadRef.current = true;
                    dispatch({ type: "setSelectedBranch", branch: data.branch ?? null });
                    break;
                case "setCommitDetail":
                    // Every commit list receives the detail another list selected; ring that row.
                    // This compact graph draws no details of its own.
                    selectedHashRef.current = data.detail.hash;
                    selectionRepoKeyRef.current = data.ciRepoKey;
                    dispatch({ type: "selectCommit", hash: data.detail.hash });
                    break;
                case "setFilterText":
                    dispatch({ type: "setFilterText", text: data.text });
                    break;
                case "setBranches":
                    dispatch({
                        type: "setBranches",
                        branches: data.branches,
                        commitChecksEnabled: data.commitChecksEnabled,
                        showCiColumn: data.showCiColumn,
                    });
                    break;
                case "loadError":
                    selectFirstOnNextLoadRef.current = false;
                    dispatch({ type: "loadError", clearCommits: !loadingMore.current });
                    loadingMore.current = false;
                    break;
                case "setCommitChecks":
                    dispatch({ type: "setCommitChecks", snapshot: data.snapshot });
                    break;
                case "setViewVisibility":
                    setIsViewVisible(data.visible);
                    break;
                case "showRebaseDialog": {
                    const previous = rebaseDialogRef.current;
                    if (previous) {
                        vscode.postMessage({
                            type: "cancelRebaseDialog",
                            requestId: previous.requestId,
                        });
                    }
                    rebaseDialogRef.current = data;
                    setRebaseDialog(data);
                    break;
                }
            }
        };

        window.addEventListener("message", handler);
        return () => window.removeEventListener("message", handler);
    }, [sendReady, vscode]);

    const handleSelectCommit = useCallback(
        (hash: string, selection?: string[]) => {
            dispatch({ type: "selectCommit", hash });
            vscode.postMessage({
                type: "selectCommit",
                hash,
                repositoryRoot: repoKey,
                ...(selection && { selection }),
            });
        },
        [vscode, repoKey],
    );

    const handleCompareVersions = useCallback(
        (request: CompareVersionsRequest) => {
            vscode.postMessage({ type: "compareVersions", ...request, repositoryRoot: repoKey });
        },
        [vscode, repoKey],
    );

    const handleFilterText = useCallback(
        (text: string) => {
            dispatch({ type: "setFilterText", text });
            if (text.length >= 3 || text.length === 0) {
                loadingMore.current = false;
                vscode.postMessage({ type: "filterText", text });
            }
        },
        [vscode],
    );

    const handleLoadMore = useCallback(() => {
        if (loadingMore.current) return;
        loadingMore.current = true;
        vscode.postMessage({ type: "loadMore" });
    }, [vscode]);

    const handleCommitAction = useCallback(
        (action: CommitAction, hash: string) => {
            vscode.postMessage({ type: "commitAction", action, hash, repositoryRoot: repoKey });
        },
        [vscode, repoKey],
    );
    const handleRequestCommitChecks = useCallback(
        (hashes: string[], force = false) => {
            for (const hash of hashes) dispatch({ type: "markCommitChecksLoading", hash });
            vscode.postMessage({ type: "requestVisibleCommitChecks", hashes, force });
        },
        [vscode],
    );

    const handleOpenCommitCheckUrl = useCallback(
        (url: string) => {
            vscode.postMessage({ type: "openCommitCheckUrl", url });
        },
        [vscode],
    );
    const handleSignInForCommitChecks = useCallback(
        (host: string) => {
            vscode.postMessage({ type: "signInForCommitChecks", host });
        },
        [vscode],
    );
    // The details pane is the separate Changed Files view, so the host relays this to it.
    const handleOpenCommitInChecks = useCallback(
        (hash: string) => {
            vscode.postMessage({ type: "openCommitInChecks", hash });
        },
        [vscode],
    );
    // "Find where CI broke" runs in the Changed Files view's Checks tab too; the row menu shows it
    // only while the Checks tab switch is on (commitMenu.tsx).
    const handleFindCiBreak = useCallback(
        (selected: CiLoadedCommit[], menuRepoKey?: string) => {
            // Rows no host named a repository for cannot be relayed; the host would drop them.
            if (menuRepoKey === undefined) return;
            vscode.postMessage({
                type: "findCiBreakInChecks",
                commits: selected,
                repoKey: menuRepoKey,
            });
        },
        [vscode],
    );
    const handleRebaseDialogSubmit = useCallback(
        (entries: readonly RebaseTodoEntry[]) => {
            const dialog = rebaseDialogRef.current;
            if (!dialog) return;
            rebaseDialogRef.current = null;
            setRebaseDialog(null);
            vscode.postMessage({
                type: "startInteractiveRebase",
                requestId: dialog.requestId,
                entries: [...entries],
            });
        },
        [vscode],
    );
    const handleRebaseDialogCancel = useCallback(() => {
        const dialog = rebaseDialogRef.current;
        if (!dialog) return;
        rebaseDialogRef.current = null;
        setRebaseDialog(null);
        vscode.postMessage({ type: "cancelRebaseDialog", requestId: dialog.requestId });
    }, [vscode]);
    return (
        <>
            {/* Keyed: nothing selected or opened in one repository outlives its rows. */}
            <CommitList
                key={repoKey}
                commits={commits}
                selectedHash={selectedHash}
                filterText={filterText}
                hasMore={hasMore}
                unpushedHashes={unpushedHashes}
                selectedBranch={selectedBranch}
                currentBranchName={currentBranchName}
                currentBranchHeadHash={currentBranchHeadHash}
                onSelectCommit={handleSelectCommit}
                onFilterText={handleFilterText}
                onLoadMore={handleLoadMore}
                onCommitAction={handleCommitAction}
                onCompareVersions={handleCompareVersions}
                commitChecks={commitChecks}
                onRequestCommitChecks={commitChecksEnabled ? handleRequestCommitChecks : undefined}
                onOpenCommitCheckUrl={commitChecksEnabled ? handleOpenCommitCheckUrl : undefined}
                onSignInForCommitChecks={
                    commitChecksEnabled ? handleSignInForCommitChecks : undefined
                }
                onOpenCommitInChecks={commitChecksEnabled ? handleOpenCommitInChecks : undefined}
                onFindCiBreak={commitChecksEnabled ? handleFindCiBreak : undefined}
                findCiBreakScope={repoKey}
                showCiColumn={showCiColumn}
                isViewVisible={isViewVisible}
                showSearch={false}
                showAuthorDate={false}
                headerLabel="Graph"
            />
            {rebaseDialog ? (
                <RebaseDialog
                    commits={rebaseDialog.commits}
                    onSubmit={handleRebaseDialogSubmit}
                    onCancel={handleRebaseDialogCancel}
                />
            ) : null}
        </>
    );
}
