import { execFile, spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { RepositoryMutationGate } from "./repositoryMutationGate";

let gitBinary = "git";
let gitBinaryLookup: Promise<string> | undefined;

/**
 * Looks up the Git program every executor spawns, and makes later spawns use it.
 *
 * On macOS `/usr/bin/git` is an xcrun shim that adds several milliseconds to every process
 * before Git itself starts, which a restore of many files pays hundreds of times. Git's own exec
 * path holds the real binary, so ask whichever `git` is on PATH once per extension host and spawn
 * that. Spawns started before the answer arrives still use `git` from PATH, so no call waits on
 * it. Other platforms keep the PATH lookup: Linux has no shim to skip, and on Windows the
 * `cmd\git.exe` launcher sets up the environment Git expects. When the lookup fails, plain `git`
 * keeps today's behaviour and its spawn reports the real error. The answer is cached for the
 * life of the process, so switching `xcode-select` mid-session takes effect after a reload.
 * Only the shim is skipped: when the first `git` on PATH is anything else (a user's wrapper, a
 * Homebrew install), it is spawned as-is so whatever it does still happens.
 */
export function resolveGitBinary(
    platform: NodeJS.Platform = process.platform,
    pathEnv: string = process.env.PATH ?? "",
): Promise<string> {
    if (platform !== "darwin") return Promise.resolve("git");
    gitBinaryLookup ??= (async () => {
        if (firstGitOnPath(pathEnv) !== "/usr/bin/git") return "git";
        const { stdout } = await promisify(execFile)("git", ["--exec-path"]);
        const binary = path.join(stdout.trim(), "git");
        return existsSync(binary) ? binary : "git";
    })()
        .catch(() => "git")
        .then((binary) => (gitBinary = binary));
    return gitBinaryLookup;
}

function firstGitOnPath(pathEnv: string): string | undefined {
    for (const dir of pathEnv.split(path.delimiter)) {
        if (!dir) continue;
        const candidate = path.join(dir, "git");
        try {
            accessSync(candidate, constants.X_OK);
            return realpathSync(candidate);
        } catch {
            // Not here; keep walking PATH the way the shell would.
        }
    }
    return undefined;
}

/** Options for a binary Git process invocation. */
export interface GitBinaryRunOptions {
    input?: Buffer;
    expectedExitCodes?: readonly number[];
    outputFile?: string;
    /** Environment variables merged over the parent process only for this Git invocation. */
    env?: Record<string, string>;
    /** Stops stdout acquisition after this many bytes, retaining only the bounded prefix. */
    maxOutputBytes?: number;
    /** Cancels this invocation and waits for the Git process to close before rejecting. */
    signal?: AbortSignal;
}

/** Raw process result for a binary Git invocation; streamed stdout is empty. */
export interface GitBinaryRunResult {
    stdout: Buffer;
    stderr: Buffer;
    exitCode: number;
    /** True when stdout reached `maxOutputBytes` and the Git process was stopped. */
    truncated: boolean;
}

/**
 * Owns the repository-scoped Git process runner used by extension Git operations.
 *
 * The executor is intentionally thin: callers provide raw Git arguments, and
 * higher layers remain responsible for validation, path safety, and workflow-
 * specific error handling. This class only binds invocations to the active
 * repository root for every invocation.
 */
export class GitExecutor {
    private repoRoot: string;
    private readonly processSemaphore = new Semaphore(MAX_CONCURRENT_PROCESSES);

    /**
     * Creates an executor rooted at the repository path selected during activation.
     *
     * `defaultEnv` pins environment variables for every Git process this executor spawns, for
     * callers that must not inherit whatever the host happens to have configured. Activation
     * passes nothing and keeps inheriting the user's real environment, which is correct for a
     * running extension. A caller that needs a repository read to be reproducible on any machine
     * — a fixture recorder, whose output is committed and compared byte for byte — pins
     * `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` here so a developer's own `~/.gitconfig` (a global
     * `diff.renames=false` is enough) cannot change what the read returns. Per-invocation
     * `options.env` still wins over this, and `process.env` is never mutated either way.
     */
    constructor(
        repoRoot: string,
        private readonly mutationGate?: RepositoryMutationGate,
        private readonly defaultEnv?: Record<string, string>,
    ) {
        this.repoRoot = repoRoot;
    }

    /**
     * Rebinds subsequent Git commands to a newly selected repository root.
     *
     * Existing callers use this when the active repository changes without
     * rebuilding every service that depends on the executor.
     */
    setRoot(repoRoot: string): void {
        this.repoRoot = repoRoot;
    }

    /**
     * Creates a sibling executor for another repository root that shares this
     * executor's mutation gate, so derived executors stay serialized with the
     * activation-owned queue and cross-process lock.
     */
    deriveFor(repoRoot: string): GitExecutor {
        return new GitExecutor(repoRoot, this.mutationGate, this.defaultEnv);
    }

    /**
     * Runs a raw Git command and returns stdout.
     *
     * Callers own argument validation, path safety, and user-facing error handling;
     * this method rejects every unexpected process exit so higher layers can
     * translate failures in workflow-specific ways. At most MAX_CONCURRENT_PROCESSES
     * spawned Git processes run concurrently per executor instance, matching the
     * previous Simple Git concurrency cap.
     *
     * `options.env` merges over a copy of the parent environment for this invocation
     * only — `process.env` is never mutated — and is forwarded on both the gated
     * (mutating) and ungated paths. It also wins over the executor's constructor
     * `defaultEnv`, so a per-call override still behaves as the innermost setting.
     *
     * The command and its lock belong to the repository that is active at the time of the call,
     * also when `setRoot` changes it while the command waits.
     */
    async run(args: string[], options: Pick<GitBinaryRunOptions, "env"> = {}): Promise<string> {
        const repoRoot = this.repoRoot;
        await this.processSemaphore.acquire();
        try {
            const output = await this.runGated(args, options, repoRoot);
            notifyGitSuccessSafely(args);
            return output;
        } finally {
            this.processSemaphore.release();
        }
    }

    /**
     * Holds the existing repository mutation gate across a short read-then-write Git sequence.
     * The supplied runner is bound to the captured root and environment and must not reacquire
     * the gate; callers validate all arguments before entering this callback.
     */
    async runWithinMutationGate<T>(
        operation: (
            run: (
                args: string[],
                options?: Pick<GitBinaryRunOptions, "expectedExitCodes">,
            ) => Promise<string>,
        ) => Promise<T>,
    ): Promise<T> {
        const repoRoot = this.repoRoot;
        const ungated = new GitExecutor(repoRoot, undefined, { ...this.defaultEnv });
        const run = async (
            args: string[],
            options: Pick<GitBinaryRunOptions, "expectedExitCodes"> = {},
        ): Promise<string> => {
            const output = (await ungated.runBinary(args, options)).stdout.toString("utf8");
            notifyGitSuccessSafely(args);
            return output;
        };
        await this.processSemaphore.acquire();
        try {
            if (!this.mutationGate) return await operation(run);
            const commonDir = (
                await ungated.runBinary(["rev-parse", "--git-common-dir"])
            ).stdout.toString("utf8");
            return await this.mutationGate.run(
                repoRoot,
                this.mutationGate.resolveCommonDir(repoRoot, commonDir),
                () => operation(run),
            );
        } finally {
            this.processSemaphore.release();
        }
    }

    /** Routes mutating commands through the repository mutation gate; others run directly. */
    private async runGated(
        args: string[],
        options: Pick<GitBinaryRunOptions, "env">,
        repoRoot: string,
    ): Promise<string> {
        const runText = async (): Promise<string> =>
            (await this.runBinary(args, options, repoRoot)).stdout.toString("utf8");
        if (!this.mutationGate || !isMutatingGitCommand(args)) return await runText();

        // Same environment as the command being gated: the probe resolves which
        // repository the gate locks, and a caller that overrode GIT_DIR or
        // GIT_COMMON_DIR would otherwise have its mutation gated against the
        // wrong one.
        const commonDir = (
            await this.runBinary(["rev-parse", "--git-common-dir"], options, repoRoot)
        ).stdout.toString("utf8");
        return await this.mutationGate.run(
            repoRoot,
            this.mutationGate.resolveCommonDir(repoRoot, commonDir),
            runText,
        );
    }

    /**
     * Runs Git without decoding stdout; output-file mode streams stdout and returns an empty buffer.
     * Status skips optional index refreshes by default so background status reads cannot take
     * the index lock from a concurrent mutation. Explicit environment settings still win.
     * `repoRoot` is only for `run`; a caller that wants another repository uses `deriveFor`.
     */
    async runBinary(
        args: string[],
        options: GitBinaryRunOptions = {},
        repoRoot = this.repoRoot,
    ): Promise<GitBinaryRunResult> {
        options.signal?.throwIfAborted();
        const expectedExitCodes = options.expectedExitCodes ?? [0];
        if (options.outputFile && options.maxOutputBytes !== undefined) {
            throw new Error(
                "Git binary output cannot be both streamed to a file and byte-limited.",
            );
        }
        const env = { ...process.env, ...this.defaultEnv, ...options.env };
        // Status runs outside the mutation gate, but normally writes refreshed stat information
        // back to the index as an optimization. That optional lock can make a concurrent stash,
        // add, or commit fail. Keep this limited to status, whose refresh honors this setting;
        // unknown commands, aliases, and mutations retain their normal environment.
        if (resolveSubcommand(args) === "status") {
            env.GIT_OPTIONAL_LOCKS ??= "0";
        }
        void resolveGitBinary();
        return new Promise<GitBinaryRunResult>((resolve, reject) => {
            const child = spawn(gitBinary, args, {
                cwd: repoRoot,
                stdio: "pipe",
                env,
            });
            const stdout: Buffer[] = [];
            const stderr: Buffer[] = [];
            const output = options.outputFile ? createWriteStream(options.outputFile) : undefined;
            let stdoutBytes = 0;
            let truncated = false;
            let terminatedForOutputLimit = false;
            let cancelled = false;
            const abort = (): void => {
                cancelled = true;
                child.kill();
            };
            const removeAbortListener = (): void =>
                options.signal?.removeEventListener("abort", abort);
            options.signal?.addEventListener("abort", abort, { once: true });
            if (options.signal?.aborted) abort();
            const stdoutDone = output
                ? pipeline(child.stdout, output)
                : new Promise<void>((resolve) => {
                      child.stdout.on("data", (chunk: Buffer) => {
                          const maxOutputBytes = options.maxOutputBytes;
                          if (maxOutputBytes === undefined) {
                              stdout.push(chunk);
                              return;
                          }
                          const remainingBytes = maxOutputBytes - stdoutBytes;
                          if (remainingBytes > 0) {
                              stdout.push(chunk.subarray(0, remainingBytes));
                              stdoutBytes += Math.min(chunk.length, remainingBytes);
                          }
                          if (chunk.length > remainingBytes) {
                              truncated = true;
                              // Latched BEFORE the kill, and never overwritten by a later chunk.
                              // `child.kill()` reports whether the signal was *sent*, which is
                              // false once the process is already gone -- so a second overflow
                              // chunk arriving after the first kill took effect used to reset this
                              // to false, and `finish` then rejected the very death it asked for.
                              // Windows delivers exactly that shape, because `TerminateProcess` is
                              // asynchronous and the pipe keeps draining behind it (#223). What
                              // this flag means is "we asked for the termination", and that is
                              // knowable without consulting the return value at all.
                              terminatedForOutputLimit = true;
                              child.kill();
                          }
                      });
                      child.stdout.once("end", resolve);
                  });
            void stdoutDone.catch(() => undefined);
            child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
            const finish = async (
                exitCode: number | null,
                signal: NodeJS.Signals | null,
            ): Promise<void> => {
                try {
                    await stdoutDone;
                } catch (error) {
                    reject(error instanceof Error ? error : new Error(String(error)));
                    return;
                }
                if (cancelled) {
                    reject(
                        Object.assign(new Error("Git command cancelled."), { name: "AbortError" }),
                    );
                    return;
                }
                const result = {
                    stdout: output ? Buffer.alloc(0) : Buffer.concat(stdout),
                    stderr: Buffer.concat(stderr),
                    exitCode: exitCode ?? -1,
                    truncated,
                };
                if (
                    result.truncated &&
                    (result.exitCode === 0 || (terminatedForOutputLimit && signal !== null))
                ) {
                    return resolve(result);
                }
                if (!signal && expectedExitCodes.includes(result.exitCode)) return resolve(result);
                const command = args.slice(0, 2).join(" ") || "(no subcommand)";
                const stderrText = result.stderr.toString("utf8").trim() || "(no stderr)";
                const outcome = signal
                    ? `was terminated by signal ${signal}`
                    : `exited with ${result.exitCode}`;
                // stdout rides along for commands that report there, such as `push --porcelain`.
                const error = new Error(`git ${command} ${outcome}: ${stderrText}`);
                // Not enumerable, so logging the error does not dump the buffer.
                Object.defineProperty(error, "stdout", { value: result.stdout });
                reject(error);
            };
            child.once("error", (error) => {
                removeAbortListener();
                reject(error);
            });
            child.once("close", (exitCode, signal) => {
                removeAbortListener();
                void finish(exitCode, signal);
            });
            // A child that exits without draining stdin breaks the pipe, so this end() fails
            // on the stream -- not on the process, which is all the handler above listens to.
            // An unhandled stream error is an uncatchable crash rather than a rejected promise,
            // so it takes a whole run down while every test in it passes. Only the failures the
            // child's own exit already accounts for are absorbed here: any other one means the
            // input never fully arrived, and swallowing it would report a clean exit for a
            // command that read a truncated stdin.
            child.stdin.once("error", (error: NodeJS.ErrnoException) => {
                if (!isExpectedStdinFailure(error, terminatedForOutputLimit || cancelled)) {
                    reject(error);
                }
            });
            if (options.input) child.stdin.end(options.input);
            else child.stdin.end();
        });
    }
}

/**
 * Whether a stdin write failure is one the child's own exit already explains.
 *
 * `EPIPE` means the child was gone before the input landed, which the close handler reports
 * on its own terms; there is nothing left to say about it. `ERR_STREAM_DESTROYED` is only
 * that harmless when this executor destroyed the stream itself by killing a child that
 * overran the output limit or was cancelled -- otherwise the stream died for an unrecorded reason.
 *
 * Everything else is a genuine write failure, and it has to reach the caller. Git reads the
 * input it was given and exits 0 on what it got, so a swallowed failure here is reported as a
 * successful command that silently ran on a truncated stdin.
 */
export function isExpectedStdinFailure(
    error: NodeJS.ErrnoException,
    terminatedForOutputLimit: boolean,
): boolean {
    if (error.code === "EPIPE") return true;
    return error.code === "ERR_STREAM_DESTROYED" && terminatedForOutputLimit;
}

/** Called after a Git command the user initiated has completed successfully. */
export type GitSuccessListener = (subcommand: string, argv: readonly string[]) => void;

/**
 * Subcommands the success hook reports.
 *
 * Deliberately narrow: IntelliGit runs read-only Git commands constantly, and a hook
 * that fired on all of them would put listener code on a hot path it has no business
 * being on. Widen this only with a reason.
 */
const NOTIFIED_SUBCOMMANDS: ReadonlySet<string> = new Set(["commit", "push"]);

/**
 * Global options that consume the argument after them, so the subcommand scan can skip
 * past their value instead of mistaking it for the subcommand.
 */
const VALUE_TAKING_GLOBAL_OPTIONS: ReadonlySet<string> = new Set([
    "-c",
    "-C",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--exec-path",
    "--super-prefix",
]);

/**
 * Finds the subcommand in an argv that may open with Git's global options.
 *
 * `argv[0]` is not the subcommand whenever a caller prepends a global option —
 * `withLiteralPathspecs` does exactly that for every path-scoped command, which silently
 * hid every panel commit from the success hook until this scan existed.
 */
function resolveSubcommand(argv: readonly string[]): string | undefined {
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === undefined) return undefined;
        if (!arg.startsWith("-")) return arg;
        if (VALUE_TAKING_GLOBAL_OPTIONS.has(arg)) index += 1;
    }
    return undefined;
}

let gitSuccessListener: GitSuccessListener | undefined;

/** Installs the process-wide success listener, or clears it when passed `undefined`. */
export function setGitSuccessListener(listener: GitSuccessListener | undefined): void {
    gitSuccessListener = listener;
}

/**
 * Reports a successful Git command to the installed listener, if any.
 *
 * Exported because `publishService` spawns its authenticated push directly and would
 * otherwise bypass the executor. A listener fault is swallowed on purpose: a Git command
 * that already succeeded must never be reported to the user as failed.
 */
export function notifyGitSuccessSafely(argv: readonly string[]): void {
    const subcommand = resolveSubcommand(argv);
    if (!subcommand || !NOTIFIED_SUBCOMMANDS.has(subcommand)) return;
    try {
        gitSuccessListener?.(subcommand, argv);
    } catch {
        // Intentionally ignored — see the doc comment above.
    }
}

function isMutatingGitCommand(args: string[]): boolean {
    const command = args[0];
    if (!command) return false;
    if (
        [
            "add",
            "am",
            "apply",
            "cherry-pick",
            "checkout",
            "clean",
            "commit",
            "merge",
            "mv",
            "pull",
            "rebase",
            "reset",
            "restore",
            "revert",
            "rm",
            "switch",
            "tag",
        ].includes(command)
    )
        return true;
    if (command === "stash") return !["list", "show"].includes(args[1] ?? "");
    if (command === "branch") return isBranchMutation(args);
    if (command === "push") return true;
    if (command === "worktree") return !["list"].includes(args[1] ?? "");
    return false;
}

/** `git branch` options that write refs or config even without naming a branch. */
const BRANCH_WRITE_FLAGS = [
    "-d",
    "-D",
    "--delete",
    "-m",
    "-M",
    "--move",
    "-c",
    "-C",
    "--copy",
    "-f",
    "--force",
    "-u",
    "--set-upstream",
    "--set-upstream-to",
    "--unset-upstream",
    "--edit-description",
];

/**
 * Classifies one `git branch` invocation, defaulting to a mutation when unsure.
 *
 * Listing branches is a read, and gating reads is not merely wasteful: the mutation
 * queue has no timeout, so a listing issued while a long mutation holds the gate —
 * a push whose pre-push hooks take minutes — waits for that mutation to finish.
 * A bare positional argument names a branch to create or rename, except under
 * `--list`, where positionals are name patterns.
 */
function isBranchMutation(args: string[]): boolean {
    const options = args.slice(1);
    if (
        options.some((option) =>
            BRANCH_WRITE_FLAGS.some((flag) => option === flag || option.startsWith(`${flag}=`)),
        )
    )
        return true;
    if (options.includes("--list") || options.includes("-l")) return false;
    return options.some((option) => !option.startsWith("-"));
}

/** Matches the previous Simple Git `maxConcurrentProcesses` cap. */
const MAX_CONCURRENT_PROCESSES = 6;

/** Tiny FIFO semaphore bounding how many Git processes one executor spawns concurrently. */
class Semaphore {
    private active = 0;
    private readonly queue: Array<() => void> = [];

    constructor(private readonly limit: number) {}

    async acquire(): Promise<void> {
        if (this.active < this.limit) {
            this.active += 1;
            return;
        }
        await new Promise<void>((resolve) => this.queue.push(resolve));
    }

    release(): void {
        const next = this.queue.shift();
        if (next) {
            next();
            return;
        }
        this.active -= 1;
    }
}
