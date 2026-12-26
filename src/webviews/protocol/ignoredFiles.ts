import type { ThemeTreeIcon } from "../../types";

/** One row of the Ignored Files group; a directory stands for everything beneath it. */
export interface IgnoredFileView {
    /** Repository-relative path without a trailing slash. */
    path: string;
    directory: boolean;
    /** Theme file icon; directories take the folder icon in the webview. */
    icon?: ThemeTreeIcon;
}

/** Host answer to one `loadIgnoredFiles` request. */
export interface IgnoredFilesReply {
    type: "ignoredFiles";
    repositoryRoot: string;
    requestId: number;
    files: IgnoredFileView[];
    /** More ignored paths exist than the listing returns. */
    truncated: boolean;
    /** Present when the listing failed; `files` is then empty. */
    error?: string;
}

/** Webview requests for the lazily read Ignored Files group. */
export type IgnoredFilesOutbound =
    | {
          /** Asks for the capped ignored listing; sent only while the group is expanded. */
          type: "loadIgnoredFiles";
          repositoryRoot?: string;
          /** Webview-local sequence number echoed in the reply. */
          requestId: number;
      }
    | {
          /** Stops a running listing after the group collapses or unmounts. */
          type: "cancelIgnoredFiles";
          repositoryRoot?: string;
      }
    | {
          /** Opens one ignored file in its default editor. */
          type: "openIgnoredFile";
          repositoryRoot?: string;
          /** Repository-relative path from the ignored listing. */
          path: string;
      };
