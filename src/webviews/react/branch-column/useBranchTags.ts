import { useCallback, useEffect, useRef, useState } from "react";
import {
    MAX_TAG_FILTER_LENGTH,
    type TagAction,
    type TagRow,
    type TagsInbound,
    type TagsOutbound,
} from "../../protocol/tags";
import { getVsCodeApi } from "../shared/vscodeApi";

// One counter per webview, so a request ID is never reused by another branch column.
let lastRequestId = 0;

/** The host's answer for the Tags section: one window of the filtered tags and their counts. */
export type BranchTagsAnswer = Omit<TagsInbound, "type" | "requestId">;

function isTagsAnswer(value: unknown): value is TagsInbound {
    return (
        typeof value === "object" &&
        value !== null &&
        (value as { type?: unknown }).type === "setTags" &&
        typeof (value as { requestId?: unknown }).requestId === "number"
    );
}

/** What the Tags section asks for. */
interface BranchTagsRequest {
    /** Whether the section is open; nothing is asked while it is closed. */
    readonly open: boolean;
    /** The branch search text, trimmed and lowercased. */
    readonly filter: string;
    /** How many matching tags to show. */
    readonly limit: number;
    /** Changes whenever the host sends the branch lists again, which is when tags may change. */
    readonly refreshKey: unknown;
}

/**
 * The Tags section's rows. The host is asked only while the section is open: when it opens, when
 * the search or the window changes, and when the branch lists arrive again. The answer shown last
 * stays on screen until the next one arrives, and only the answer to the newest request is taken.
 */
export function useBranchTags({ open, filter, limit, refreshKey }: BranchTagsRequest): {
    answer: BranchTagsAnswer | null;
    /** Whether `answer` is for the search shown now, not one still kept from an earlier search. */
    answersFilter: boolean;
    runAction: (action: TagAction, tag: TagRow, seenCurrentBranch: string) => void;
} {
    const [answer, setAnswer] = useState<BranchTagsAnswer | null>(null);
    const [answeredFilter, setAnsweredFilter] = useState<string | null>(null);
    const newest = useRef<number | null>(null);
    const newestFilter = useRef(filter);

    useEffect(() => {
        const onMessage = (event: MessageEvent<unknown>): void => {
            const data = event.data;
            if (!isTagsAnswer(data) || data.requestId !== newest.current) return;
            setAnswer({
                tags: data.tags,
                matched: data.matched,
                total: data.total,
                ...(data.repoKey === undefined ? {} : { repoKey: data.repoKey }),
                ...(data.failed ? { failed: true as const } : {}),
                ...(data.truncated ? { truncated: true as const } : {}),
            });
            setAnsweredFilter(newestFilter.current);
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
    }, []);

    // No tag the section lists has a name longer than the host's search limit, so a longer search
    // matches nothing; it is answered here, as the host would refuse it.
    const searchTooLong = filter.length > MAX_TAG_FILTER_LENGTH;

    // The host owns the tags; this keeps its answer in step with what the section shows.
    useEffect(() => {
        if (!open || searchTooLong) return;
        const requestId = ++lastRequestId;
        newest.current = requestId;
        newestFilter.current = filter;
        getVsCodeApi<TagsOutbound>().postMessage({ type: "requestTags", requestId, filter, limit });
    }, [open, filter, limit, refreshKey, searchTooLong]);

    const repoKey = answer?.repoKey;
    const runAction = useCallback(
        (action: TagAction, tag: TagRow, seenCurrentBranch: string) => {
            getVsCodeApi<TagsOutbound>().postMessage({
                type: "tagAction",
                action,
                tagName: tag.name,
                seenCurrentBranch,
                seenObjectHash: tag.objectHash,
                ...(repoKey === undefined ? {} : { repositoryRoot: repoKey }),
            });
        },
        [repoKey],
    );

    return {
        answer: searchTooLong
            ? { tags: [], matched: 0, total: answer?.total ?? 0, ...(repoKey && { repoKey }) }
            : answer,
        answersFilter: searchTooLong || answeredFilter === filter,
        runAction,
    };
}
