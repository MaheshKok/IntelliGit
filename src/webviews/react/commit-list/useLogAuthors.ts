import { useCallback, useEffect, useRef, useState } from "react";
import type { LogAuthor, LogFiltersInbound, LogFiltersOutbound } from "../../protocol/logFilters";
import { getVsCodeApi } from "../shared/vscodeApi";

// One counter per webview, so a request id is never reused by another filter bar.
let lastRequestId = 0;

/** The User filter's list: not asked yet, on its way, read, or unreadable. */
export type LogAuthorsState =
    | { readonly status: "idle" }
    | { readonly status: "loading" }
    | {
          readonly status: "loaded";
          readonly authors: readonly LogAuthor[];
          readonly me: LogAuthor | null;
      }
    | { readonly status: "failed" };

type LogAuthorsAnswer = Extract<LogFiltersInbound, { type: "logAuthors" }>;

function isLogAuthorsAnswer(value: unknown): value is LogAuthorsAnswer {
    return (
        typeof value === "object" &&
        value !== null &&
        (value as { type?: unknown }).type === "logAuthors" &&
        typeof (value as { requestId?: unknown }).requestId === "number"
    );
}

/**
 * The recent authors and the user's own identity for the User filter's menu. Nothing is read
 * until `request` is called, which the menu does each time it opens; the list read last stays on
 * screen while the next one is on its way, and only the answer to the newest request is taken.
 */
export function useLogAuthors(): { state: LogAuthorsState; request: () => void } {
    const [state, setState] = useState<LogAuthorsState>({ status: "idle" });
    const newest = useRef<number | null>(null);

    const request = useCallback(() => {
        const requestId = ++lastRequestId;
        newest.current = requestId;
        setState((current) => (current.status === "loaded" ? current : { status: "loading" }));
        getVsCodeApi<LogFiltersOutbound>().postMessage({ type: "requestLogAuthors", requestId });
    }, []);

    useEffect(() => {
        const onMessage = (event: MessageEvent<unknown>): void => {
            const data = event.data;
            if (!isLogAuthorsAnswer(data) || data.requestId !== newest.current) return;
            newest.current = null;
            setState(
                data.failed
                    ? { status: "failed" }
                    : { status: "loaded", authors: data.authors, me: data.me },
            );
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, []);

    return { state, request };
}
