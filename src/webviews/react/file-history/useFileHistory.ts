import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HistoryChangedFile } from "../../protocol/fileHistory";
import type { FileHistoryState, HistoryInbound, HistoryOutbound } from "../../protocol/fileHistory";
import type { DiffViewerData } from "../../protocol/diffViewerTypes";
import type { DiffViewerHost } from "../diff-viewer/diffViewerHost";
import { getVsCodeApi } from "../shared/vscodeApi";

/** History never owns a writable document, including comparisons against local content. */
function ignoreEdit(): void {}

/** A slow host read in flight, as the host described it. */
interface HistoryProgress {
    message: string;
    cancellable: boolean;
}

/** Owns history messaging and invalidates every preview before a new selection can resolve. */
export function useFileHistory() {
    const api = useMemo(() => getVsCodeApi<HistoryOutbound>(), []);
    const [state, setState] = useState<FileHistoryState | null>(null);
    const [selected, setSelected] = useState<string[]>([]);
    const [data, setData] = useState<DiffViewerData | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [progress, setProgress] = useState<HistoryProgress | null>(null);
    const [files, setFiles] = useState<HistoryChangedFile[] | null>(null);
    const [filesTruncated, setFilesTruncated] = useState(false);
    const [activeFile, setActiveFile] = useState<string | null>(null);
    const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
    const snapshot = useRef<FileHistoryState | null>(null);
    const selection = useRef<string[]>([]);
    const requestId = useRef(0);
    const local = useRef(false);
    const whitespace = useRef(false);
    const file = useRef<string | undefined>(undefined);

    /** Invalidates in-flight data synchronously, before React renders the cleared surface. */
    const clearPreview = useCallback(() => {
        requestId.current += 1;
        setData(null);
        setError(null);
    }, []);

    /** Asks for the current comparison; only the newest and oldest highlighted rows are sent. */
    const request = useCallback(() => {
        const hashes = selection.current;
        if (!hashes.length) return;
        const endpoints = hashes.length > 1 ? [hashes[0], hashes[hashes.length - 1]] : hashes;
        api.postMessage({
            type: "historySelect",
            hashes: endpoints,
            requestId: requestId.current,
            local: local.current,
            ignoreWhitespace: whitespace.current,
            ...(file.current === undefined ? {} : { file: file.current }),
        });
    }, [api]);

    /** Preserves all highlighted rows but compares only their newest and oldest endpoints. */
    const select = useCallback(
        (hashes: string[], compareLocal = false) => {
            clearPreview();
            selection.current = hashes;
            local.current = compareLocal;
            file.current = undefined;
            setSelected(hashes);
            setFiles(null);
            setActiveFile(null);
            request();
        },
        [clearPreview, request],
    );

    /** Previews another file of the folder comparison already listed for the selection. */
    const selectFile = (path: string) => {
        clearPreview();
        file.current = path;
        setActiveFile(path);
        request();
    };

    // One host event commits its related snapshot and selection together.
    // react-doctor-disable-next-line react-doctor/no-cascading-set-state
    useEffect(() => {
        /** Accepts only the current preview; history snapshots retain selection during pagination. */
        const receive = (event: MessageEvent<HistoryInbound>) => {
            const message = event.data;
            if (message.type === "historyState") {
                const previous = snapshot.current;
                snapshot.current = message.state;
                setState(message.state);
                setLoading(false);
                setProgress(null);
                setError(null);
                const sameHistory =
                    previous?.path === message.state.path && previous.ref === message.state.ref;
                const retained = sameHistory
                    ? selection.current.filter((hash) =>
                          message.state.entries.some((entry) => entry.hash === hash),
                      )
                    : [];
                const first = message.state.entries[0];
                select(
                    sameHistory ? retained : first ? [first.hash] : [],
                    retained.length > 0 && local.current,
                );
            } else if (message.type === "historyScope") {
                // The rows stay, and so do a running read's progress and the last error.
                if (snapshot.current) {
                    snapshot.current = { ...snapshot.current, scope: message.scope };
                    setState(snapshot.current);
                }
            } else if (message.type === "historyLoading") {
                // A search started again replaces the failed or cancelled first one.
                if (!snapshot.current) setError(null);
                setProgress({ message: message.message, cancellable: message.cancellable });
            } else if (message.type === "historyError") {
                setError(message.message);
                setLoading(false);
                setProgress(null);
            } else if (message.type === "historyDiff" && message.requestId === requestId.current) {
                setError(message.error ?? message.data?.loadError ?? null);
                // Strip edit ownership at the embedding boundary: the existing renderer stays read-only.
                setData(message.data ? { ...message.data, editablePane: undefined } : null);
                if (message.files) {
                    setFiles(message.files);
                    setFilesTruncated(message.truncated === true);
                    setActiveFile(message.file ?? null);
                }
            }
        };
        window.addEventListener("message", receive);
        api.postMessage({ type: "historyReady" });
        return () => window.removeEventListener("message", receive);
    }, [api, select]);

    /** Invalidates the preview while retaining selection when refreshing the same history ref. */
    const refresh = (ref: string) => {
        if (snapshot.current?.ref === ref) clearPreview();
        else select([]);
        setLoading(true);
        api.postMessage({ type: "historyRefresh", ref });
    };
    /** Stops the host's slow read; the host answers with the outcome. */
    const cancel = () => api.postMessage({ type: "historyCancel" });
    /** Reissues the current immutable comparison with the viewer's whitespace preference. */
    const handleIgnoreMode = () => {
        whitespace.current = !whitespace.current;
        setIgnoreWhitespace(whitespace.current);
        clearPreview();
        request();
    };
    const host: DiffViewerHost = {
        data,
        error,
        ignoreMode: ignoreWhitespace ? "whitespace" : "none",
        handleIgnoreMode,
        handleEdit: ignoreEdit,
    };
    return {
        state,
        selected,
        loading,
        progress,
        files,
        filesTruncated,
        activeFile,
        error,
        host,
        select,
        selectFile,
        refresh,
        cancel,
        postMessage: api.postMessage.bind(api),
    };
}
