import { useEffect, useState } from "react";
import type {
    IgnoredFileView,
    IgnoredFilesOutbound,
    IgnoredFilesReply,
} from "../../../protocol/ignoredFiles";
import { getVsCodeApi } from "../../shared/vscodeApi";

/** The last answered listing and the request key it answered. */
interface IgnoredFilesAnswer {
    key: string;
    files: IgnoredFileView[];
    truncated: boolean;
    error?: string;
}

/** What the Ignored Files group renders from the latest listing. */
export interface IgnoredFilesView {
    /** A listing for the current key is on its way; earlier rows stay visible meanwhile. */
    loading: boolean;
    /** Undefined until the first listing answers. */
    files?: IgnoredFileView[];
    truncated: boolean;
    error?: string;
}

// Webview-wide, so replies meant for another repository's group never match.
let requestSequence = 0;

function isIgnoredFilesReply(value: unknown): value is IgnoredFilesReply {
    return (
        typeof value === "object" &&
        value !== null &&
        (value as { type?: unknown }).type === "ignoredFiles" &&
        typeof (value as { requestId?: unknown }).requestId === "number" &&
        Array.isArray((value as { files?: unknown }).files)
    );
}

/**
 * Asks the host for the ignored listing while `open`, and again whenever `reloadKey` changes.
 *
 * Nothing is requested while the group is collapsed. Collapsing or unmounting with a listing in
 * flight cancels it on the host, so a large walk stops instead of finishing unseen.
 */
export function useIgnoredFiles(
    repositoryRoot: string | undefined,
    open: boolean,
    reloadKey: string,
): IgnoredFilesView {
    const [answer, setAnswer] = useState<IgnoredFilesAnswer>();
    const key = `${repositoryRoot ?? ""}\0${reloadKey}`;
    useEffect(() => {
        if (!open) return;
        const api = getVsCodeApi<IgnoredFilesOutbound>();
        const scope = repositoryRoot ? { repositoryRoot } : {};
        const requestId = ++requestSequence;
        let answered = false;
        const receive = (event: MessageEvent<unknown>) => {
            const reply = event.data;
            if (!isIgnoredFilesReply(reply) || reply.requestId !== requestId) return;
            if (repositoryRoot && reply.repositoryRoot !== repositoryRoot) return;
            answered = true;
            setAnswer({
                key,
                files: reply.files,
                truncated: reply.truncated === true,
                error: typeof reply.error === "string" ? reply.error : undefined,
            });
        };
        window.addEventListener("message", receive);
        api.postMessage({ type: "loadIgnoredFiles", requestId, ...scope });
        return () => {
            window.removeEventListener("message", receive);
            if (!answered) api.postMessage({ type: "cancelIgnoredFiles", ...scope });
        };
    }, [key, open, repositoryRoot]);
    const current = answer?.key === key;
    return {
        loading: open && !current,
        files: answer?.files,
        truncated: answer?.truncated === true,
        error: current ? answer?.error : undefined,
    };
}
