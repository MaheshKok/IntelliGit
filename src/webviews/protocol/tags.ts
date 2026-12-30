// Messages for the branch tree's Tags section, shared by the bottom Git log and the IntelliGit
// tab. The host reads the tags, filters them and hands over one window of rows at a time; the
// webview asks only while the section is open.

/** Rows one window adds; "Show more" asks for the next window. */
export const TAG_WINDOW_SIZE = 200;
/**
 * Largest window a webview may ask for: a forged request cannot ask the host for everything, and the
 * section never renders more rows than stay quick; a search finds the rest.
 */
export const MAX_TAG_WINDOW = 2_000;
/** Longest branch-search text the host filters tags by. */
export const MAX_TAG_FILTER_LENGTH = 255;

/** The namespace of a tag's full ref, which also marks a tag in the commit-history filter. */
const TAG_REF_PREFIX = "refs/tags/";

/** One local tag as the Tags section shows it. */
export interface TagRow {
    /** Name without `refs/tags/`. */
    readonly name: string;
    /** The commit the tag points to; an annotated tag's own object is peeled. */
    readonly hash: string;
    /** What the ref holds, which an action sends back so a moved tag is refused. */
    readonly objectHash: string;
    /** Whether the tag is an annotated tag object rather than a plain ref. */
    readonly annotated: boolean;
    /** What `hash` is when it is no commit, such as `tree`; the commit actions do not apply. */
    readonly targetType?: string;
}

/**
 * Tag context-menu actions accepted from graph webviews. The host checks each value, the tag name
 * and that the tag still exists before it runs Git.
 */
export const TAG_ACTION_VALUES = [
    "checkoutTag",
    "newBranchFromTag",
    "showTagDiffWithWorkingTree",
    "mergeTagIntoCurrent",
    "pushTag",
    "deleteTag",
    "deleteTagOnServer",
] as const;

/** Action value sent by tag context menus. */
export type TagAction = (typeof TAG_ACTION_VALUES)[number];

/** Narrows an untrusted action string before it reaches tag command dispatch. */
export function isTagAction(value: string): value is TagAction {
    return TAG_ACTION_VALUES.includes(value as TagAction);
}

/** A validated tag context-menu request as host providers forward it. */
export interface TagActionRequest {
    action: TagAction;
    tagName: string;
    /** Current branch the menu named, empty for a detached HEAD; Merge refuses once it changed. */
    seenCurrentBranch?: string;
    /** What the shown tag held; the action is refused once the tag holds another object. */
    seenObjectHash?: string;
}

/** The commit-history filter that shows a tag's history: its full ref. */
export function tagHistoryFilter(name: string): string {
    return `${TAG_REF_PREFIX}${name}`;
}

/** The tag a commit-history filter shows, or `undefined` when it shows a branch or everything. */
export function tagOfHistoryFilter(filter: string | null): string | undefined {
    return filter?.startsWith(TAG_REF_PREFIX) ? filter.slice(TAG_REF_PREFIX.length) : undefined;
}

/** Tag requests a graph webview sends to its host. */
export type TagsOutbound =
    | {
          /** Asks for the first `limit` tags whose name contains `filter`; sent while Tags is open. */
          type: "requestTags";
          /** Echoed in the answer, so an answer to an older request is told apart. */
          requestId: number;
          /** The branch search text, lowercased and trimmed; empty for every tag. */
          filter: string;
          /** How many matching rows to send; Show More adds {@link TAG_WINDOW_SIZE}. */
          limit: number;
      }
    | {
          /** Runs a tag context-menu action on the host side. */
          type: "tagAction";
          /** `repoKey` of the answer that brought the row; the host refuses another repository. */
          repositoryRoot?: string;
          /** Validated against {@link TAG_ACTION_VALUES} before dispatch. */
          action: TagAction;
          /** Tag name from the shown list; the host checks it and that the tag still exists. */
          tagName: string;
          /** Current branch the menu showed, empty for a detached HEAD. */
          seenCurrentBranch?: string;
          /** The `objectHash` of the row the action was chosen on. */
          seenObjectHash?: string;
      };

/** Tag rows a host posts to its graph webview. */
export type TagsInbound = {
    /** The answer to `requestTags`. */
    type: "setTags";
    requestId: number;
    /** The first matching tags, newest first. */
    tags: TagRow[];
    /** How many tags match the filter; more than `tags.length` when the window cut them off. */
    matched: number;
    /** How many tags the repository has. */
    total: number;
    /** The repository the tags were read from; absent when that is not certain. */
    repoKey?: string;
    /** Set when the tags could not be read; the counts are then zero. */
    failed?: true;
    /** Set when Git was stopped at the output budget; the counts cover the newest tags only. */
    truncated?: true;
};
