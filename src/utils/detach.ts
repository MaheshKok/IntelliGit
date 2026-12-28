/** Logs a rejection nothing else handled. */
function logDetachedFailure(error: unknown): void {
    console.error("[IntelliGit] A step that runs in the background failed:", error);
}

/**
 * Starts work the caller must not wait for, such as a notification that can sit unanswered in the
 * notification center. A rejection goes to `onError`, and anything `onError` throws or rejects
 * with is logged, so no rejection is ever left unhandled.
 */
export function detach(
    task: Thenable<unknown>,
    onError: (error: unknown) => unknown = logDetachedFailure,
): void {
    void Promise.resolve(task).then(undefined, onError).then(undefined, logDetachedFailure);
}
