/**
 * How long `deactivate` waits for the drain. VS Code gives `deactivate` about 5 s in all, and the
 * globalState queue still needs its turn after this one, so a write that never settles must not
 * use it up.
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000;

/** What `deactivate` still waits for; the latest repository-mode activation replaces it. */
let drain: () => Promise<unknown> = () => Promise.resolve();

/**
 * Sets the work `deactivate` waits for, such as CI cache clears that have not finished writing.
 *
 * @param next - Returns a promise that settles once that work has; it must not reject.
 */
export function setShutdownDrain(next: () => Promise<unknown>): void {
    drain = next;
}

/** Resolves when the work set by `setShutdownDrain` has settled, or after `SHUTDOWN_DRAIN_TIMEOUT_MS`. */
export async function whenShutdownDrained(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS);
    });
    try {
        await Promise.race([drain(), timedOut]);
    } finally {
        clearTimeout(timer);
    }
}
