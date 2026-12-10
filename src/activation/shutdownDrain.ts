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

/** Resolves when the work set by `setShutdownDrain` has settled. */
export async function whenShutdownDrained(): Promise<void> {
    await drain();
}
