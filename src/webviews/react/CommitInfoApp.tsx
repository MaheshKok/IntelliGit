import React, { useCallback, useEffect, useReducer } from "react";
import { createRoot } from "react-dom/client";
import { ChakraProvider } from "@chakra-ui/react";
import type { CommitDetail, ThemeFolderIconMap, ThemeIconFont, ThemeTreeIcon } from "../../types";
import type { CommitInfoOutbound, CommitInfoInbound } from "../protocol/commitInfoTypes";
import type { OpenCommitFileDiffMessage } from "../protocol/commitChanges";
import { getVsCodeApi } from "./shared/vscodeApi";
import theme from "./commit-panel/theme";
import { CommitInfoPane } from "./commit-info/CommitInfoPane";
import { openChecksTab } from "./commit-info/checks/checksTabState";
import { retireCiBisect, startCiBisect } from "./commit-info/checks/ciBisect";
import { ThemeIconFontFaces } from "./shared/components/ThemeIconFontFaces";

const vscode = getVsCodeApi<CommitInfoOutbound, unknown>();
// One per page load: a reload runs this module again and gets a new id. `getRandomValues`, not
// `randomUUID`: the latter exists only in secure contexts, and the visual harness is plain http.
const PAGE_ID = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join(
    "-",
);
// The host sends one click again, under its relay id, when a reload races this page's answer.
let startedRelayId: number | undefined;

interface CommitInfoState {
    detail: CommitDetail | null;
    loading: boolean;
    folderIcon?: ThemeTreeIcon;
    folderExpandedIcon?: ThemeTreeIcon;
    folderIconsByName?: ThemeFolderIconMap;
    iconFonts: ThemeIconFont[];
    ciRepoKey?: string;
    commitChecksEnabled?: boolean;
}

type CommitInfoAction =
    | { type: "clear"; loading?: boolean }
    | {
          type: "setCommitDetail";
          detail: CommitDetail;
          folderIcon?: ThemeTreeIcon;
          folderExpandedIcon?: ThemeTreeIcon;
          folderIconsByName?: ThemeFolderIconMap;
          iconFonts: ThemeIconFont[];
          ciRepoKey?: string;
          commitChecksEnabled?: boolean;
      };

const initialCommitInfoState: CommitInfoState = {
    detail: null,
    loading: false,
    iconFonts: [],
};

function commitInfoReducer(_state: CommitInfoState, action: CommitInfoAction): CommitInfoState {
    switch (action.type) {
        case "clear":
            return { ...initialCommitInfoState, loading: action.loading ?? false };
        case "setCommitDetail":
            return {
                detail: action.detail,
                loading: false,
                folderIcon: action.folderIcon,
                folderExpandedIcon: action.folderExpandedIcon,
                folderIconsByName: action.folderIconsByName,
                iconFonts: action.iconFonts,
                ciRepoKey: action.ciRepoKey,
                commitChecksEnabled: action.commitChecksEnabled,
            };
        default: {
            const exhaustive: never = action;
            return exhaustive;
        }
    }
}

/**
 * Hosts the standalone commit-info webview and mirrors extension-owned commit
 * detail, file-icon theme data, and clear messages into local React state.
 */
// Webview entrypoint owns root render side effects; Fast Refresh component-export rule is not applicable here.
// react-doctor-disable-next-line react-doctor/only-export-components
function App(): React.ReactElement {
    const [state, dispatch] = useReducer(commitInfoReducer, initialCommitInfoState);

    useEffect(() => {
        // Repository of the detail on screen, mirrored from the messages that set or clear it.
        let shownRepoKey: string | undefined;
        // An "Open in Checks" received while nothing is shown waits for the next detail, whose
        // repository decides whether it applies.
        let heldRepoKey: string | undefined;
        const handler = (event: MessageEvent<CommitInfoInbound>) => {
            const msg = event.data;
            switch (msg.type) {
                case "clear":
                    shownRepoKey = undefined;
                    retireCiBisect(msg.ciRepoKey);
                    dispatch({ type: "clear", loading: msg.loading ?? false });
                    return;
                case "setCommitDetail":
                    shownRepoKey = msg.ciRepoKey;
                    retireCiBisect(msg.ciRepoKey);
                    if (heldRepoKey !== undefined && heldRepoKey === shownRepoKey) openChecksTab();
                    heldRepoKey = undefined;
                    dispatch({
                        type: "setCommitDetail",
                        detail: msg.detail,
                        folderIcon: msg.folderIcon,
                        folderExpandedIcon: msg.folderExpandedIcon,
                        folderIconsByName: msg.folderIconsByName,
                        iconFonts: msg.iconFonts ?? [],
                        ciRepoKey: msg.ciRepoKey,
                        commitChecksEnabled: msg.commitChecksEnabled,
                    });
                    return;
                case "openChecksTab":
                    // The sidebar graph selects the row itself; this view only switches the tab.
                    if (shownRepoKey === undefined) heldRepoKey = msg.repoKey;
                    else if (msg.repoKey === shownRepoKey) openChecksTab();
                    return;
                case "startCiBisectInChecks":
                    // The sidebar graph's "Find where CI broke": this view's Checks tab runs it.
                    // The answer tells the host this page's listener ran, so it stops holding it.
                    vscode.postMessage({
                        type: "ciBisectRelayReceived",
                        relayId: msg.relayId,
                        pageId: PAGE_ID,
                    });
                    if (msg.relayId === startedRelayId) return;
                    startedRelayId = msg.relayId;
                    startCiBisect(msg.repoKey, msg.commits);
                    return;
                case "commitCiDetail":
                case "commitCiDetailInvalidated":
                case "ciLogPreview":
                case "ciLogResult":
                case "ciActionResult":
                case "ciHistory":
                case "changedSinceGreen":
                case "ciBisectProgress":
                case "ciBisectResult":
                case "commitFileStats":
                    // useCommitCiDetail, the job's log panel, the action buttons, the history
                    // tags, the changed-since-green list and the bisect listen for their own
                    // messages.
                    return;
                default: {
                    const exhaustive: never = msg;
                    void exhaustive;
                    return;
                }
            }
        };

        window.addEventListener("message", handler);
        vscode.postMessage({ type: "ready", pageId: PAGE_ID });
        return () => window.removeEventListener("message", handler);
    }, []);

    const handleOpenDiff = useCallback((request: OpenCommitFileDiffMessage) => {
        vscode.postMessage(request);
    }, []);

    return (
        <>
            <ThemeIconFontFaces fonts={state.iconFonts} />
            <CommitInfoPane
                detail={state.detail}
                loading={state.loading}
                folderIcon={state.folderIcon}
                folderExpandedIcon={state.folderExpandedIcon}
                folderIconsByName={state.folderIconsByName}
                onOpenDiff={handleOpenDiff}
                ciRepoKey={state.ciRepoKey}
                commitChecksEnabled={state.commitChecksEnabled}
            />
        </>
    );
}

const root = createRoot(document.getElementById("root")!);
root.render(
    <ChakraProvider theme={theme}>
        <App />
    </ChakraProvider>,
);
