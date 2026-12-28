// Messages for the Git log's User, Date and Paths filters, shared by the bottom Git log and the
// IntelliGit tab. The host owns the filters, as it owns the branch filter: the webview asks for a
// change and shows what the host echoes back.

/** The Date filter's ready-made ranges, as JetBrains offers them; each counts back from now. */
export const LOG_DATE_PRESETS = ["last24Hours", "last7Days", "last30Days"] as const;

/** One of {@link LOG_DATE_PRESETS}. */
export type LogDatePreset = (typeof LOG_DATE_PRESETS)[number];

/**
 * The Date filter: a ready-made range that the host counts back from the time it reads the log,
 * or a chosen range. A chosen range holds instants in milliseconds since the epoch, worked out by
 * the webview from the calendar days in its own time zone; either end may be open.
 */
export type LogDateFilter =
    | { readonly kind: "preset"; readonly preset: LogDatePreset }
    | { readonly kind: "range"; readonly since?: number; readonly until?: number };

/** The User, Date and Paths filters of one Git log view. */
export interface CommitLogFilters {
    /**
     * Text an author's name or email contains, compared without case. A commit by any of them is
     * listed, as is one by the user themselves when {@link me} is set.
     */
    readonly authors: readonly string[];
    /** Lists the commits of the repository's own Git user (`user.name` / `user.email`). */
    readonly me: boolean;
    readonly date: LogDateFilter | null;
    /** Repository-relative files or folders; a commit that changed any of them is listed. */
    readonly paths: readonly string[];
}

/** No User, Date or Paths filter. */
export const EMPTY_LOG_FILTERS: CommitLogFilters = {
    authors: [],
    me: false,
    date: null,
    paths: [],
};

/** Most authors one User filter may name. */
export const MAX_LOG_FILTER_AUTHORS = 20;
/** Longest text one author entry may have. */
export const MAX_LOG_FILTER_AUTHOR_LENGTH = 200;
/** Most paths one Paths filter may name. */
export const MAX_LOG_FILTER_PATHS = 50;

/** Whether any of the User, Date or Paths filters is set. */
export function hasLogFilters(filters: CommitLogFilters): boolean {
    return (
        filters.me ||
        filters.authors.length > 0 ||
        filters.date !== null ||
        filters.paths.length > 0
    );
}

/** One person in the User filter's list: an author of the repository's recent commits. */
export interface LogAuthor {
    readonly name: string;
    readonly email: string;
}

/** Filter requests a graph webview sends to its host. */
export type LogFiltersOutbound =
    | {
          /** Replaces the view's User, Date and Paths filters and reads the log's first page again. */
          type: "setLogFilters";
          /** Validated by the host before any of it reaches Git. */
          filters: CommitLogFilters;
          /** The epoch of the host's last "logFilters"; an older one's request is refused. */
          epoch: number;
      }
    | {
          /** Asks for the User filter's list; sent when the User menu opens, never on a refresh. */
          type: "requestLogAuthors";
          /** Echoed in the answer, so an answer to an older request is told apart. */
          requestId: number;
      }
    | {
          /** Opens the system picker for files or folders and adds the picked ones to the Paths filter. */
          type: "pickLogPaths";
          /** The epoch of the host's last "logFilters"; an older one's request is refused. */
          epoch: number;
      };

/** Filter state a host posts to its graph webview. */
export type LogFiltersInbound =
    | {
          /** The filters the host applies now; it may differ from what the webview asked for. */
          type: "logFilters";
          filters: CommitLogFilters;
          /**
           * Advances on every repository switch; the webview sends it back with each request, so
           * one chosen before a switch is told apart.
           */
          epoch: number;
          /**
           * Set when a first page is read next with these filters, which replaces a page of more
           * rows still loading. A refusal or a repost reads nothing.
           */
          reloads?: true;
      }
    | {
          /** The answer to `requestLogAuthors`. */
          type: "logAuthors";
          requestId: number;
          /** Authors of the recent commits, newest first, one entry per name. */
          authors: LogAuthor[];
          /** The repository's own Git user, or `null` when `user.name` and `user.email` are unset. */
          me: LogAuthor | null;
          /** Set when the list could not be read; `authors` is then empty. */
          failed?: true;
      };
