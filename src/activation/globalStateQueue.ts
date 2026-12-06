import type * as vscode from "vscode";

type GlobalState = vscode.ExtensionContext["globalState"];

/** Settles once every globalState write queued so far has settled. */
let lastQueuedWrite: Promise<unknown> = Promise.resolve();

/**
 * Resolves when every globalState write queued so far has reached VS Code and settled, failed
 * ones included, so `deactivate` can keep a closing window from dropping queued writes.
 */
export async function whenGlobalStateWritesSettled(): Promise<void> {
    await lastQueuedWrite;
}

/**
 * Returns a context whose `globalState` starts each write only after the previous one settled.
 *
 * VS Code replaces the extension host's whole globalState copy with every echo of a write
 * (extHostMemento.ts `onDidChangeStorage`), and flushes that whole copy on the next write. A
 * write that starts before an earlier write's echo has landed can therefore be rolled back,
 * in memory and on disk. Each write's promise settles only after the main thread applied it,
 * and the main thread sends the echo before that reply, so one write at a time keeps every
 * echo behind the writes that follow it. A queued value is served to readers until it is
 * handed to VS Code, so callers still read their own writes at once.
 *
 * VS Code settles a write when the main thread replies to its storage call; if that reply never
 * came, later globalState writes would wait behind it and stay unsaved, while reads still see them.
 * The queue orders this window's writes only: another window's write can still replace this
 * window's copy between a write and VS Code's flush of it.
 *
 * @param context - The context VS Code passed to `activate`; it may be frozen.
 */
export function queueGlobalStateWrites(context: vscode.ExtensionContext): vscode.ExtensionContext {
    const real = context.globalState;
    const queued = new Map<string, { value: unknown; order: number }>();
    let order = 0;
    let tail: Promise<unknown> = Promise.resolve();

    const globalState: GlobalState = {
        keys: () => {
            const keys = new Set(real.keys());
            for (const [key, { value }] of queued) {
                if (value === undefined) keys.delete(key);
                else keys.add(key);
            }
            return [...keys];
        },
        get: (key: string, defaultValue?: unknown) => {
            const entry = queued.get(key);
            if (!entry) return real.get(key, defaultValue);
            return entry.value === undefined ? defaultValue : entry.value;
        },
        update: (key: string, value: unknown) => {
            // The same copy VS Code keeps, so a queued read matches a settled one and a value
            // that cannot be stored throws here, as VS Code's own update does.
            const stored: unknown =
                value !== null && typeof value === "object"
                    ? JSON.parse(JSON.stringify(value))
                    : value;
            const mine = ++order;
            queued.set(key, { value: stored, order: mine });
            const run = tail.then(() => {
                // VS Code holds the value from this call on; a later queued write keeps its entry.
                if (queued.get(key)?.order === mine) queued.delete(key);
                return real.update(key, stored);
            });
            tail = run.catch(() => undefined);
            lastQueuedWrite = tail;
            return run;
        },
        setKeysForSync: (keys: readonly string[]) => real.setKeysForSync(keys),
    };

    // An own property on a child keeps every other member, and works when VS Code froze `context`.
    return Object.create(context, {
        globalState: { value: globalState, enumerable: true },
    }) as vscode.ExtensionContext;
}
