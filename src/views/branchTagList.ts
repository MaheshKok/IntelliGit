// Host side of the branch tree's Tags section, shared by the bottom Git log and the IntelliGit
// tab. Tags are read only while a webview asks for them, which it does only while the section is
// open; one read serves every request until the branch lists change, and each answer carries one
// window of the filtered rows, so a repository with thousands of tags never posts them all.

import type { GitOps } from "../git/operations";
import { logGitOpsWarning } from "../git/operationSupport";
import { tagNameOfRef, type GitTagList, type GitTagRef } from "../git/tags";
import type { TagRow, TagsInbound, TagsOutbound } from "../webviews/protocol/tags";
import { readTagListRequest } from "./messageValidation";

/** Git reads the Tags section makes; a provider's `GitOps` satisfies it. */
type BranchTagListGit = Pick<GitOps, "listTagRefs" | "readTagRef">;

/** What a graph host lends its Tags section. */
export interface BranchTagListHost {
    /** The host's Git facade, read at every call so a repository switch is followed. */
    readonly git: () => BranchTagListGit;
    readonly post: (message: TagsInbound) => void;
    /** The repository the rows belong to, which their actions must name; absent when unknown. */
    readonly repoKey: () => string | undefined;
}

function toRow(tag: GitTagRef): TagRow {
    return {
        name: tag.name,
        hash: tag.hash,
        objectHash: tag.objectHash,
        annotated: tag.annotated,
        ...(tag.targetType ? { targetType: tag.targetType } : {}),
    };
}

/** One graph host's Tags section: the tag list it read last and the webview's requests for it. */
export class BranchTagListController {
    /** Advances whenever the refs may have changed; a list read for an older one is stale. */
    private refsVersion = 0;
    /** Advances on a repository switch or a closed view; their pending answers are dropped. */
    private generation = 0;
    private cache?: { readonly version: number; readonly list: GitTagList };
    private pending?: {
        readonly version: number;
        readonly read: Promise<GitTagList>;
        readonly stop: AbortController;
    };
    private reads = new AbortController();

    /** Creates the controller for one graph host; it reads and posts through `host`. */
    constructor(private readonly host: BranchTagListHost) {}

    /** Answers one `requestTags` message; its fields are untrusted. */
    async handleMessage(message: Extract<TagsOutbound, { type: "requestTags" }>): Promise<void> {
        const { requestId, filter, limit } = readTagListRequest({ ...message });
        const generation = this.generation;
        const repoKey = this.host.repoKey();
        const scope = repoKey === undefined ? {} : { repoKey };
        const version = this.refsVersion;
        let list: GitTagList;
        try {
            list = await this.readTags();
        } catch (error) {
            if (generation !== this.generation) return;
            // The branch lists changed meanwhile, which stops the read; answer from a new one.
            if (version !== this.refsVersion) return this.handleMessage(message);
            logGitOpsWarning("Reading the tags for the branch tree failed", error);
            this.host.post({
                type: "setTags",
                requestId,
                tags: [],
                matched: 0,
                total: 0,
                failed: true,
                ...scope,
            });
            return;
        }
        if (generation !== this.generation) return;
        if (version !== this.refsVersion) return this.handleMessage(message);
        const { tags, truncated } = list;
        const needle = filter.trim().toLowerCase();
        const matches = needle
            ? tags.filter((tag) => tag.name.toLowerCase().includes(needle))
            : tags;
        this.host.post({
            type: "setTags",
            requestId,
            tags: matches.slice(0, limit).map(toRow),
            matched: matches.length,
            total: tags.length,
            ...(truncated ? { truncated: true as const } : {}),
            ...scope,
        });
    }

    /**
     * Marks the list stale because the branch lists were read again, which is when refs may have
     * changed. Nothing is read now: the webview asks again if its Tags section is open.
     */
    branchesChanged(): void {
        this.refsVersion += 1;
        this.cache = undefined;
        // Its answer would be dropped; the requests waiting for it read again.
        this.pending?.stop.abort();
        this.pending = undefined;
    }

    /** Drops the list and every pending answer, for a repository switch. */
    reset(): void {
        this.branchesChanged();
        this.stopReads();
    }

    /** Stops the running read and drops its answers, for a view that closes. */
    stopReads(): void {
        this.generation += 1;
        this.pending = undefined;
        this.reads.abort();
        this.reads = new AbortController();
    }

    /**
     * Whether a commit-history filter is a tag's full ref, as a click in the Tags section sets it,
     * and the repository still has that tag. The list read for the open section answers without
     * Git; otherwise one ref is looked up. A failed lookup keeps the filter, so that the log read
     * reports what went wrong instead of the filter vanishing.
     */
    async isTagHistoryFilter(filter: string): Promise<boolean> {
        const name = tagNameOfRef(filter);
        if (name === undefined) return false;
        // A list cut short at its budget does not have every tag.
        if (this.cache && !this.cache.list.truncated) {
            return this.cache.list.tags.some((tag) => tag.name === name);
        }
        try {
            const version = this.refsVersion;
            const found = await this.host.git().readTagRef(name, this.reads.signal);
            // Refs that changed during the lookup may have changed this answer too.
            return version === this.refsVersion
                ? found !== undefined
                : await this.isTagHistoryFilter(filter);
        } catch (error) {
            logGitOpsWarning("Looking up the tag the Git log is filtered by failed", error);
            return true;
        }
    }

    /** The current list: the cached one, the read already running for it, or a new read. */
    private readTags(): Promise<GitTagList> {
        const version = this.refsVersion;
        if (this.cache?.version === version) return Promise.resolve(this.cache.list);
        if (this.pending?.version === version) return this.pending.read;
        const stop = new AbortController();
        const read = this.host
            .git()
            .listTagRefs(AbortSignal.any([this.reads.signal, stop.signal]))
            .then((list) => {
                if (this.refsVersion === version) this.cache = { version, list };
                return list;
            });
        const pending = { version, read, stop };
        this.pending = pending;
        const settle = (): void => {
            if (this.pending === pending) this.pending = undefined;
        };
        read.then(settle, settle);
        return read;
    }
}
