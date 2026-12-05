// Commit stamps on disk, one file per commit in the extension's global storage folder, which
// every window of the extension shares (#425). globalState cannot hold them: VS Code keeps an
// extension's whole globalState as one value and each window writes its whole copy, so a
// window writing from an older copy puts back old stamps, and a window that has not received
// a new stamp yet checks against its old one. A file is read fresh on every lookup and a
// write replaces only its own commit's file.

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

/** One stored commit stamp. */
export interface CommitStampRecord {
    readonly token: string;
    /** When it was written (epoch ms); read by the cleanup. */
    readonly at: number;
    /**
     * The re-runs and cancels begun on the commit and not yet ended, by their begin token: until
     * the latest of these times (epoch ms) no window saves or serves the commit.
     */
    readonly holds?: Readonly<Record<string, number>>;
}

/** What a stamp file read found. */
export type CommitStampRead =
    | { readonly kind: "none" }
    | { readonly kind: "record"; readonly record: CommitStampRecord }
    | { readonly kind: "malformed" }
    // Not a commit hash, or the file could not be read (Windows answers EBUSY or EPERM while
    // another window replaces it): nothing may be saved or served on it.
    | { readonly kind: "unreadable" };

/** The file-system calls the store makes; tests replace them to act out Windows failures. */
export interface CommitStampFileSystem {
    exists(path: string): boolean;
    readText(path: string): string;
    mkdir(path: string): Promise<void>;
    /** Creates the file, failing if it exists. */
    create(path: string, text: string): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    remove(path: string): Promise<void>;
    list(path: string): Promise<string[]>;
    modifiedAt(path: string): Promise<number>;
}

/**
 * How long one write keeps retrying a create or rename that another window's open handle
 * refuses (a design constant): long enough for a reader to close a tiny file, short enough
 * that a re-run is not held up when the folder is really unwritable.
 */
export const STAMP_WRITE_DEADLINE_MS = 2_000;

/**
 * A temp file older than this is no write in flight: every write gives up at the deadline,
 * and the minute on top covers a slow disk and a clock step (a design constant).
 */
export const STAMP_TEMP_STALE_MS = STAMP_WRITE_DEADLINE_MS + 60_000;

/**
 * A commit's lock file older than this was left by a window that stopped mid-update: every
 * holder stops writing at its deadline, so twice that leaves a whole deadline of margin.
 */
export const STAMP_LOCK_STALE_MS = 2 * STAMP_WRITE_DEADLINE_MS;

/** Error codes of a handle another process holds open; anything else fails at once. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

const isTransient = (error: unknown): boolean => TRANSIENT_CODES.has(errorCode(error) ?? "");

const NONE: CommitStampRead = { kind: "none" };
const MALFORMED: CommitStampRead = { kind: "malformed" };
const UNREADABLE: CommitStampRead = { kind: "unreadable" };

const NODE_FILE_SYSTEM: CommitStampFileSystem = {
    exists: (path) => fs.statSync(path, { throwIfNoEntry: false }) !== undefined,
    readText: (path) => fs.readFileSync(path, "utf8"),
    mkdir: async (path) => {
        await fsp.mkdir(path, { recursive: true });
    },
    create: (path, text) => fsp.writeFile(path, text, { flag: "wx" }),
    rename: (from, to) => fsp.rename(from, to),
    remove: (path) => fsp.rm(path, { force: true }),
    list: (path) => fsp.readdir(path),
    modifiedAt: async (path) => (await fsp.stat(path)).mtimeMs,
};

/** Store tuning; tests replace the file system and the clock. */
export interface CommitStampFilesOptions {
    fileSystem?: CommitStampFileSystem;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

/** The commit stamp files in one folder. */
export class CommitStampFiles {
    private readonly fileSystem: CommitStampFileSystem;
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;

    /**
     * Reads and writes the stamps under `folder`.
     *
     * @param folder - Where the stamp files live; created on the first write.
     * @param options - File system and clock overrides.
     */
    constructor(
        private readonly folder: string,
        options: CommitStampFilesOptions = {},
    ) {
        this.fileSystem = options.fileSystem ?? NODE_FILE_SYSTEM;
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    /**
     * Reads the commit's stamp from disk, synchronously, so every check sees the latest one.
     *
     * @param hash - Commit hash, in any letter case.
     */
    read(hash: string): CommitStampRead {
        const name = fileName(hash);
        if (name === undefined) return UNREADABLE;
        const path = join(this.folder, name);
        try {
            if (!this.fileSystem.exists(path)) return NONE;
            const value: unknown = JSON.parse(this.fileSystem.readText(path));
            return isStampRecord(value) ? { kind: "record", record: value } : MALFORMED;
        } catch (error) {
            // Deleted between the check and the read.
            if (errorCode(error) === "ENOENT") return NONE;
            return error instanceof SyntaxError ? MALFORMED : UNREADABLE;
        }
    }

    /**
     * Writes the commit's stamp: a temp file renamed into place, so a reader sees the old file
     * or the new one, never part of one. A create or rename another window's open handle
     * refuses is retried until {@link STAMP_WRITE_DEADLINE_MS}; then the write rejects.
     *
     * @param hash - Commit hash, in any letter case.
     * @param record - The stamp to store.
     */
    async write(hash: string, record: CommitStampRecord): Promise<void> {
        const name = fileName(hash);
        if (name === undefined) throw new Error("A commit stamp needs a commit hash.");
        const deadline = this.now() + STAMP_WRITE_DEADLINE_MS;
        await this.fileSystem.mkdir(this.folder);
        await this.replace(name, record, deadline);
    }

    /**
     * Reads the commit's stamp and writes `change` of it while holding the commit's lock file,
     * so another window's update in between cannot be lost. A window of an older version takes
     * no lock, so its write can still land between this read and this write. A lock older than
     * {@link STAMP_LOCK_STALE_MS} is taken over; a live one is waited on until the deadline,
     * then the update rejects and writes nothing.
     *
     * @param hash - Commit hash, in any letter case.
     * @param change - The stamp to store, given the one on disk.
     */
    async update(
        hash: string,
        change: (current: CommitStampRead) => CommitStampRecord,
    ): Promise<void> {
        const name = fileName(hash);
        if (name === undefined) throw new Error("A commit stamp needs a commit hash.");
        const deadline = this.now() + STAMP_WRITE_DEADLINE_MS;
        const lock = this.lockOf(name);
        const owner = randomUUID();
        await this.fileSystem.mkdir(this.folder);
        await this.retry(deadline, () => this.takeLock(lock, owner), isLockBusy);
        try {
            let current = UNREADABLE;
            // An open handle can refuse the read for a moment. A stamp never read is never
            // replaced: it may hold other windows' re-runs, which they could then not end.
            await this.retry(
                deadline,
                () => {
                    current = this.read(hash);
                    return current.kind === "unreadable"
                        ? Promise.reject(new Error("The commit stamp could not be read."))
                        : Promise.resolve();
                },
                () => true,
            );
            await this.replace(name, change(current), deadline);
        } finally {
            await this.releaseLock(lock, owner);
        }
    }

    // The commit's lock file: update and cleanup must name the same one.
    private lockOf(name: string): string {
        return join(this.folder, `${name.slice(0, -".json".length)}.lock`);
    }

    // A temp file renamed into place, never after the deadline: by then a waiting window may
    // have taken this one's lock over as stale.
    private async replace(name: string, record: CommitStampRecord, deadline: number) {
        const temp = join(this.folder, `${name.slice(0, -".json".length)}.${randomUUID()}.tmp`);
        try {
            await this.retry(deadline, () => this.fileSystem.create(temp, JSON.stringify(record)));
            if (this.now() >= deadline)
                throw new Error("The commit stamp write passed its deadline.");
            await this.retry(deadline, () => this.fileSystem.rename(temp, join(this.folder, name)));
        } catch (error) {
            // The write's own failure is what the caller must see, not the cleanup's.
            await this.fileSystem.remove(temp).catch(() => undefined);
            throw error;
        }
    }

    // Creates the lock holding this update's own id; a stale one is removed and the create
    // retried.
    private async takeLock(lock: string, owner: string): Promise<void> {
        try {
            await this.fileSystem.create(lock, owner);
        } catch (error) {
            if (errorCode(error) === "EEXIST" && (await this.isStaleLock(lock))) {
                await this.removeLockIf(lock, (_held, at) => this.isStaleAt(at));
            }
            throw error;
        }
    }

    // Only this update's own lock is removed: one taken over as stale is the new holder's. An
    // open handle's refusal is retried for one more deadline; a lock still left behind goes
    // stale and is taken over or cleaned up.
    private async releaseLock(lock: string, owner: string): Promise<void> {
        await this.retry(this.now() + STAMP_WRITE_DEADLINE_MS, () =>
            this.removeLockIf(lock, (held) => held === owner),
        ).catch(() => undefined);
    }

    /**
     * Moves the lock aside before judging it, so a lock another window created after the
     * caller looked is judged itself and put back, never deleted by its name. While it is
     * aside a third window can take the lock; putting it back then fails and both hold it.
     * That needs two windows acting on one lock in the same moment as this one.
     */
    private async removeLockIf(
        lock: string,
        removable: (held: string, at: number) => boolean,
    ): Promise<void> {
        const aside = `${lock.slice(0, -".lock".length)}.${randomUUID()}.tmp`;
        try {
            await this.fileSystem.rename(lock, aside);
        } catch (error) {
            if (isTransient(error)) throw error;
            // Released or taken over meanwhile: nothing to remove.
            return;
        }
        let held: string;
        let at: number;
        try {
            held = this.fileSystem.readText(aside);
            at = await this.fileSystem.modifiedAt(aside);
        } catch (error) {
            // Unjudged: back as it was, for a later look.
            await this.fileSystem.rename(aside, lock).catch(() => undefined);
            throw error;
        }
        if (!removable(held, at)) {
            try {
                await this.fileSystem.create(lock, held);
            } catch (error) {
                // EEXIST: a newer lock is in place, the race described above. Anything else:
                // moved back as it was, and the caller tries again or leaves it.
                if (errorCode(error) !== "EEXIST") {
                    await this.fileSystem.rename(aside, lock).catch(() => undefined);
                    throw error;
                }
            }
        }
        await this.fileSystem.remove(aside);
    }

    private async isStaleLock(lock: string): Promise<boolean> {
        // A lock released meanwhile is not stale: the create is simply tried again.
        return this.isStaleAt(await this.fileSystem.modifiedAt(lock).catch(() => this.now()));
    }

    private isStaleAt(at: number): boolean {
        return this.now() - at > STAMP_LOCK_STALE_MS;
    }

    /**
     * Writes the commit's stamp only when it has none, so a stamp another window wrote since
     * the caller looked is kept. Created in place: a reader may catch the file half written,
     * which reads as malformed and so matches no saved entry.
     *
     * @param hash - Commit hash, in any letter case.
     * @param record - The stamp to store.
     */
    async createIfAbsent(hash: string, record: CommitStampRecord): Promise<void> {
        const name = fileName(hash);
        if (name === undefined) throw new Error("A commit stamp needs a commit hash.");
        const deadline = this.now() + STAMP_WRITE_DEADLINE_MS;
        await this.fileSystem.mkdir(this.folder);
        try {
            await this.retry(deadline, () =>
                this.fileSystem.create(join(this.folder, name), JSON.stringify(record)),
            );
        } catch (error) {
            if (errorCode(error) !== "EEXIST") throw error;
        }
    }

    /**
     * Deletes temp files no write still owns and, once more than `limit` stamps exist, every
     * stamp last written (or held) longer than `keepMs` ago. Failures are ignored: a later
     * cleanup tries again.
     *
     * @param keepMs - How long a stamp must be kept; older entries it could match are gone by then.
     * @param limit - Stamps kept before old ones are deleted.
     */
    async cleanup(keepMs: number, limit: number): Promise<void> {
        let names: string[];
        try {
            names = await this.fileSystem.list(this.folder);
        } catch {
            return;
        }
        const now = this.now();
        const temps = await Promise.all(
            names
                .filter((name) => name.endsWith(".tmp"))
                .map(async (name) => {
                    const path = join(this.folder, name);
                    const at = await this.fileSystem.modifiedAt(path).catch(() => now);
                    return now - at > STAMP_TEMP_STALE_MS ? [path] : [];
                }),
        );
        // A lock judged stale here may have been taken over meanwhile, and moving it aside to
        // judge it leaves the path empty for a moment: its commit's stamp waits for a later cleanup.
        const swept = new Set<string>();
        await Promise.all(
            names
                .filter((name) => name.endsWith(".lock"))
                .map(async (name) => {
                    const lock = join(this.folder, name);
                    if (!(await this.isStaleLock(lock))) return;
                    swept.add(`${name.slice(0, -".lock".length)}.json`);
                    await this.removeLockIf(lock, (_held, at) => this.isStaleAt(at)).catch(
                        () => undefined,
                    );
                }),
        );
        const stamps = names.filter((name) => STAMP_FILE.test(name));
        const expired =
            stamps.length <= limit
                ? []
                : stamps.filter((name) => !swept.has(name) && this.isExpired(name, now, keepMs));
        await Promise.all([
            ...temps.flat().map((path) => this.fileSystem.remove(path).catch(() => undefined)),
            ...expired.map((name) =>
                this.removeIfExpired(name, now, keepMs).catch(() => undefined),
            ),
        ]);
    }

    private isExpired(name: string, now: number, keepMs: number): boolean {
        const read = this.read(name.slice(0, -".json".length));
        if (read.kind !== "record") return false;
        const last = Math.max(read.record.at, ...Object.values(read.record.holds ?? {}));
        return now - last > keepMs;
    }

    // Judged again under the commit's lock, which an update holds from its read to its write,
    // so a stamp another window renewed since the first look is kept. A lock already held is
    // an update under way: the create fails and the stamp is left for a later cleanup. A window
    // of an older version cleans up without the lock and can still delete a renewed stamp.
    private async removeIfExpired(name: string, now: number, keepMs: number): Promise<void> {
        const lock = this.lockOf(name);
        const owner = randomUUID();
        await this.takeLock(lock, owner);
        try {
            if (this.isExpired(name, now, keepMs))
                await this.fileSystem.remove(join(this.folder, name));
        } finally {
            await this.releaseLock(lock, owner);
        }
    }

    private async retry(
        deadline: number,
        operation: () => Promise<void>,
        retryable: (error: unknown) => boolean = isTransient,
    ): Promise<void> {
        for (let delay = 10; ; delay *= 2) {
            try {
                // Retries are serial by design: each one waits for the handle to close.
                // react-doctor-disable-next-line react-doctor/async-await-in-loop
                return await operation();
            } catch (error) {
                const left = deadline - this.now();
                if (!retryable(error) || left <= 0) throw error;
                // react-doctor-disable-next-line react-doctor/async-await-in-loop
                await this.sleep(Math.min(delay, left));
                // A retry never starts at or past the deadline.
                if (this.now() >= deadline) throw error;
            }
        }
    }
}

const STAMP_FILE = /^[0-9a-f]{4,64}\.json$/;

// Lowercase: macOS and Windows ignore letter case in file names, so two spellings of one
// commit must name one file on every system, never two on Linux and one elsewhere.
function fileName(hash: string): string | undefined {
    const lower = hash.toLowerCase();
    return /^[0-9a-f]{4,64}$/.test(lower) ? `${lower}.json` : undefined;
}

// Another window holds the lock (EEXIST), or Windows refuses the create while it is deleted.
function isLockBusy(error: unknown): boolean {
    return errorCode(error) === "EEXIST" || isTransient(error);
}

function errorCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : undefined;
}

/**
 * True for a well-formed stored stamp.
 *
 * @param value - A parsed stamp file or an old globalState stamp.
 */
export function isStampRecord(value: unknown): value is CommitStampRecord {
    if (!value || typeof value !== "object") return false;
    const record = value as Partial<Record<keyof CommitStampRecord, unknown>>;
    return (
        typeof record.token === "string" &&
        typeof record.at === "number" &&
        Number.isFinite(record.at) &&
        (record.holds === undefined ||
            (typeof record.holds === "object" &&
                record.holds !== null &&
                !Array.isArray(record.holds) &&
                Object.values(record.holds).every(
                    (until) => typeof until === "number" && Number.isFinite(until),
                )))
    );
}
