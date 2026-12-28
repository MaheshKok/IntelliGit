import { useEffect, useState } from "react";
import type {
    IgnoredFileView,
    IgnoredFilesOutbound,
    IgnoredFilesReply,
} from "../../../protocol/ignoredFiles";
import { getVsCodeApi } from "../../shared/vscodeApi";

/** The last answered listing, the request key it answered and the repository it lists. */
interface IgnoredFilesAnswer {
    key: string;
    repositoryRoot: string | undefined;
    files: IgnoredFileView[];
    truncated: boolean;
    error?: string;
}

/** What the Ignored Files group renders from the latest listing. */
export interface IgnoredFilesView {
    /**
     * A listing for the current key is on its way; earlier rows of the same repository stay
     * visible meanwhile.
     */
    loading: boolean;
    /** Undefined until a listing of this repository answers without an error. */
    files?: IgnoredFileView[];
    truncated: boolean;
    error?: string;
}

// Webview-wide, so replies meant for another repository's group never match. It starts from the
// clock, so a reply to the document this one replaced cannot carry one of its numbers.
let requestSequence = Date.now() * 1000;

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
                repositoryRoot,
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
    // Another repository's rows would open the same paths in this one.
    const usable =
        answer !== undefined &&
        answer.repositoryRoot === repositoryRoot &&
        answer.error === undefined;
    return {
        loading: open && !current,
        files: usable ? answer.files : undefined,
        truncated: usable && answer.truncated,
        error: current ? answer?.error : undefined,
    };
}
