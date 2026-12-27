import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CommitDetail, CommitFile } from "../../../types";
import type {
    CommitChangesPaneOutbound,
    CommitFileStatsMessage,
    CommitFileStatsReplyFile,
} from "../../protocol/commitChanges";
import { getVsCodeApi } from "../shared/vscodeApi";

/** Paths per request; the host refuses more. */
const STATS_BATCH = 128;
/** Rows that scroll into view together are asked for in one request. */
const STATS_DELAY_MS = 24;

/** The list a scope compares, `from..to`; a plain commit detail has none. */
function listKeyOf(detail: CommitDetail | null): string | undefined {
    return detail?.scope ? `${detail.scope.from}..${detail.scope.to}` : undefined;
}

/**
 * Line counts of a comparison list ({@link CommitDetail.scope}), asked for as rows become visible
 * and merged into its files. A reply for another list is ignored; every row is asked for once.
 * The files of a plain commit detail, whose counts are final, come back unchanged.
 */
export function useCommitFileStats(detail: CommitDetail | null): {
    files: CommitFile[];
    onVisible: (file: CommitFile) => void;
} {
    const listKey = listKeyOf(detail);
    const [loaded, setLoaded] = useState<{
        key?: string;
        stats: ReadonlyMap<string, CommitFileStatsReplyFile>;
    }>({ stats: new Map() });
    // The list whose rows were asked for, and the batch still waiting to be sent.
    const asked = useRef<{ key?: string; paths: Set<string> }>({ paths: new Set() });
    const queued = useRef<{ from: string; to: string; files: CommitFile[] } | undefined>(undefined);
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    useEffect(() => {
        const onMessage = (event: MessageEvent<unknown>): void => {
            const data = event.data as Partial<CommitFileStatsMessage> | null;
            if (data?.type !== "commitFileStats" || !Array.isArray(data.files)) return;
            const key = `${data.from}..${data.to}`;
            if (key !== asked.current.key) return;
            const files = data.files;
            setLoaded((previous) => {
                const stats = new Map(previous.key === key ? previous.stats : []);
                for (const file of files) stats.set(file.path, file);
                return { key, stats };
            });
        };
        window.addEventListener("message", onMessage);
        return () => {
            window.removeEventListener("message", onMessage);
            if (timer.current !== undefined) clearTimeout(timer.current);
            timer.current = undefined;
        };
    }, []);

    // A list left before its counts arrived asks again when it is shown again: the host stops the
    // reads of a list it leaves and answers none of them.
    useEffect(() => {
        if (asked.current.key === listKey) return;
        asked.current = { key: listKey, paths: new Set() };
        queued.current = undefined;
    }, [listKey]);

    const scope = detail?.scope;
    const onVisible = useCallback(
        (file: CommitFile) => {
            if (!scope || file.statsState !== "pending") return;
            const key = `${scope.from}..${scope.to}`;
            if (asked.current.key !== key) {
                asked.current = { key, paths: new Set() };
                queued.current = undefined;
            }
            if (asked.current.paths.has(file.path)) return;
            asked.current.paths.add(file.path);
            queued.current ??= { from: scope.from, to: scope.to, files: [] };
            queued.current.files.push(file);
            if (timer.current !== undefined) return;
            timer.current = setTimeout(() => {
                timer.current = undefined;
                const batch = queued.current;
                queued.current = undefined;
                if (!batch) return;
                for (let start = 0; start < batch.files.length; start += STATS_BATCH) {
                    getVsCodeApi<CommitChangesPaneOutbound>().postMessage({
                        type: "requestCommitFileStats",
                        from: batch.from,
                        to: batch.to,
                        files: batch.files
                            .slice(start, start + STATS_BATCH)
                            .map(({ path, oldPath }) =>
                                oldPath === undefined ? { path } : { path, oldPath },
                            ),
                    });
                }
            }, STATS_DELAY_MS);
        },
        [scope],
    );

    const listedFiles = detail?.files;
    const files = useMemo(() => {
        const list = listedFiles ?? [];
        if (!listKey || loaded.key !== listKey) return list;
        return list.map((file) => {
            const counted = loaded.stats.get(file.path);
            return counted
                ? {
                      ...file,
                      additions: counted.additions,
                      deletions: counted.deletions,
                      statsState: counted.statsState,
                  }
                : file;
        });
    }, [listKey, listedFiles, loaded]);

    return { files, onVisible };
}
