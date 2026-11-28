import React from "react";
import { VscChevronDown, VscChevronRight } from "react-icons/vsc";
import {
    alsoRed,
    compare,
    flaky,
    flakyLineOf,
    historyChecksOf,
    isComplete,
    type CiFlakyCommit,
    type CiHistory,
    type CiHistoryCheck,
    type CiHistoryLineCommit,
    type CiHistoryTag,
} from "../../../../shared/ci/history";
import { ELAPSED_TICK_MS, isOverdue } from "../../../../shared/ci/timing";
import type { CiAttemptHistory, CiCoverage, CiJob, CiRun, CommitCiDetail } from "../../../../types";
import { StateIcon } from "../../commit-list/CommitChecksPopover";
import { t } from "../../shared/i18n";
import { JETBRAINS_UI } from "../../shared/tokens";
import {
    badgeStateOf,
    blocksMerge,
    formatCiDuration,
    formatCiDurationMs,
    formatCiStart,
    stateLabel,
} from "./ciFormat";
import { checksStyles } from "./checksStyles";

interface CheckTreeProps {
    detail: CommitCiDetail;
    /** The commit shown; a commit that is the default branch's tip gets no "also red" tag. */
    hash?: string;
    /** The snapshots the history tags compare with; absent until the host answers. */
    history?: CiHistory;
    /** The history answer found no default branch, or another one than the detail's. */
    defaultBranchUnknown?: boolean;
    selectedJobId: string | null;
    onSelectJob: (job: CiJob) => void;
    onOpenUrl: (url: string) => void;
    onRefresh: () => void;
}

/**
 * The run, job and step tree. Failed jobs start expanded down to their failing step;
 * flat checks sit under "Other checks", or alone with no header when there are no runs.
 */
export function CheckTree({
    detail,
    hash,
    history,
    defaultBranchUnknown,
    selectedJobId,
    onSelectJob,
    onOpenUrl,
    onRefresh,
}: CheckTreeProps): React.ReactElement {
    const historyCurrent = historyChecksOf(detail);
    // A history answer with no default branch, or another one than the detail's, leaves required
    // status unknown (§8): no blocks-merge tags.
    const blocks: typeof blocksMerge = (required, state) =>
        !defaultBranchUnknown &&
        blocksMerge(required, state, detail.capabilities.neutralBlocksMerge);
    // A name is proven unique in the commit only when every population the join counts is whole.
    const complete =
        detail.runsCoverage === "full" &&
        detail.otherChecksCoverage === "full" &&
        detail.runs.every((run) => run.jobsCoverage === "full");
    const tagsFor = (check: CiHistoryCheck): React.ReactElement | null =>
        history ? (
            <HistoryTags
                check={check}
                current={historyCurrent}
                complete={complete}
                history={history}
                hash={hash}
                attempts={detail.attemptHistory ?? NO_ATTEMPTS}
                attemptsCounted={detail.capabilities.attemptHistory}
                runUrlOf={(runId) => detail.runs.find((run) => run.id === runId)?.url}
                onOpenUrl={onOpenUrl}
                onRefresh={onRefresh}
            />
        ) : null;
    // Keyed by job id; a job not in the map follows its default (expanded when it failed).
    const [expanded, setExpanded] = React.useState<ReadonlyMap<string, boolean>>(new Map());
    const isExpanded = (job: CiJob): boolean => expanded.get(job.id) ?? job.state === "failure";
    const toggle = (job: CiJob): void =>
        setExpanded((prev) => new Map(prev).set(job.id, !isExpanded(job)));
    useSecondTick(
        detail.runs.some(
            (run) => run.state === "running" || run.jobs.some((job) => job.state === "running"),
        ),
    );
    // Read on every render; the tick above re-renders once a second while anything runs.
    const now = Date.now();

    return (
        <div
            role="list"
            data-testid="ci-tree"
            aria-label={t("commit.checks.title")}
            style={treeStyle}
        >
            <CoverageNote
                coverage={detail.runsCoverage}
                pageBoundKey="commit.checks.tab.runsPageBound"
                rejectedKey="commit.checks.tab.runsRejectedNext"
            />
            {detail.runs.map((run) => (
                <RunGroup
                    key={run.id}
                    run={run}
                    now={now}
                    showSteps={detail.capabilities.steps}
                    selectedJobId={selectedJobId}
                    isExpanded={isExpanded}
                    onToggle={toggle}
                    onSelectJob={onSelectJob}
                    onOpenUrl={onOpenUrl}
                    onRefresh={onRefresh}
                    tagsFor={tagsFor}
                    blocks={blocks}
                />
            ))}
            {detail.otherChecks.length > 0 && detail.runs.length > 0 ? (
                <div style={groupHeaderStyle}>{t("commit.checks.tab.otherChecks")}</div>
            ) : null}
            {detail.otherChecks.map((check, index) => (
                <div
                    // Flat checks may carry no id and may repeat a name; position breaks the tie.
                    // react-doctor-disable-next-line react-doctor/no-array-index-as-key -- Provider rows can be identical.
                    key={`${check.id ?? check.name}:${index}`}
                    role="listitem"
                    data-testid="ci-check-row"
                    style={{ ...rowStyle, paddingLeft: 12 }}
                >
                    <StateIcon state={check.state} />
                    <span style={checksStyles.visuallyHidden}>{stateLabel(check.state)}</span>
                    {check.url ? (
                        <button
                            type="button"
                            style={{ ...checksStyles.linkButton, ...nameStyle }}
                            onClick={() => onOpenUrl(check.url!)}
                        >
                            {check.name}
                        </button>
                    ) : (
                        <span style={nameStyle}>{check.name}</span>
                    )}
                    {blocks(check.required, check.state) ? <BlocksMergeTag /> : null}
                    {tagsFor(check)}
                    {check.durationMs !== undefined ? (
                        <span data-testid="ci-check-duration" style={checksStyles.muted}>
                            {formatCiDurationMs(check.durationMs)}
                        </span>
                    ) : null}
                    {check.description ? (
                        <span style={{ ...checksStyles.muted, ...ellipsisStyle }}>
                            {check.description}
                        </span>
                    ) : null}
                </div>
            ))}
            <CoverageNote
                coverage={detail.otherChecksCoverage}
                pageBoundKey="commit.checks.tab.checksPageBound"
                rejectedKey="commit.checks.tab.checksRejectedNext"
            />
        </div>
    );
}

function RunGroup({
    run,
    now,
    showSteps,
    selectedJobId,
    isExpanded,
    onToggle,
    onSelectJob,
    onOpenUrl,
    onRefresh,
    tagsFor,
    blocks,
}: {
    run: CiRun;
    now: number;
    showSteps: boolean;
    selectedJobId: string | null;
    isExpanded: (job: CiJob) => boolean;
    onToggle: (job: CiJob) => void;
    onSelectJob: (job: CiJob) => void;
    onOpenUrl: (url: string) => void;
    onRefresh: () => void;
    tagsFor: (check: CiHistoryCheck) => React.ReactElement | null;
    blocks: typeof blocksMerge;
}): React.ReactElement {
    return (
        <div>
            <div role="listitem" data-testid="ci-run-row" style={{ ...rowStyle, paddingLeft: 12 }}>
                <StateIcon state={badgeStateOf(run.state)} />
                <span style={checksStyles.visuallyHidden}>{stateLabel(run.state)}</span>
                <span style={{ ...nameStyle, fontWeight: 600 }}>{run.name}</span>
                <Timing item={run} now={now} />
                <span style={{ ...checksStyles.muted, ...ellipsisStyle }}>
                    {formatCiStart(run.startedAt)}
                </span>
            </div>
            {run.jobs.map((job) => {
                const expandable = showSteps && job.steps.length > 0;
                const open = expandable && isExpanded(job);
                return (
                    <React.Fragment key={job.id}>
                        <div
                            role="listitem"
                            tabIndex={0}
                            data-testid="ci-job-row"
                            data-name={job.name}
                            aria-current={selectedJobId === job.id ? "true" : undefined}
                            onClick={() => onSelectJob(job)}
                            onKeyDown={(event) => {
                                // A key pressed on a control inside the row belongs to that control.
                                if (event.target !== event.currentTarget) return;
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    onSelectJob(job);
                                } else if (
                                    expandable &&
                                    event.key === (open ? "ArrowLeft" : "ArrowRight")
                                ) {
                                    event.preventDefault();
                                    onToggle(job);
                                }
                            }}
                            style={{
                                ...rowStyle,
                                paddingLeft: 24,
                                cursor: "pointer",
                                background:
                                    selectedJobId === job.id
                                        ? JETBRAINS_UI.color.selected
                                        : undefined,
                            }}
                        >
                            {expandable ? (
                                <button
                                    type="button"
                                    style={checksStyles.iconButton}
                                    aria-label={job.name}
                                    aria-expanded={open}
                                    tabIndex={-1}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        onToggle(job);
                                    }}
                                >
                                    {open ? (
                                        <VscChevronDown size={12} aria-hidden="true" />
                                    ) : (
                                        <VscChevronRight size={12} aria-hidden="true" />
                                    )}
                                </button>
                            ) : null}
                            <StateIcon state={badgeStateOf(job.state)} />
                            <span style={checksStyles.visuallyHidden}>{stateLabel(job.state)}</span>
                            <span style={nameStyle}>{job.name}</span>
                            {blocks(job.required, job.state) ? <BlocksMergeTag /> : null}
                            {tagsFor({
                                logicalId: job.logicalId,
                                name: job.checkName,
                                state: job.state,
                            })}
                            {job.optional ? (
                                <span
                                    data-testid="ci-tag-optional"
                                    style={{ ...checksStyles.tag, color: JETBRAINS_UI.color.muted }}
                                >
                                    {t("commit.checks.tab.optional")}
                                </span>
                            ) : null}
                            <Timing item={job} now={now} />
                            <span style={{ ...checksStyles.muted, ...ellipsisStyle }}>
                                {formatCiStart(job.startedAt)}
                            </span>
                        </div>
                        {open
                            ? job.steps.map((step) => (
                                  <div
                                      key={step.number}
                                      role="listitem"
                                      data-testid="ci-step-row"
                                      data-failed={step.state === "failure" ? "true" : undefined}
                                      style={{ ...rowStyle, paddingLeft: 56 }}
                                  >
                                      <StateIcon state={badgeStateOf(step.state)} />
                                      <span style={checksStyles.visuallyHidden}>
                                          {stateLabel(step.state)}
                                      </span>
                                      <span style={nameStyle}>{step.name}</span>
                                      <span style={checksStyles.muted}>
                                          {formatCiDuration(step.startedAt, step.completedAt)}
                                      </span>
                                      <span style={{ ...checksStyles.muted, ...ellipsisStyle }}>
                                          {formatCiStart(step.startedAt)}
                                      </span>
                                  </div>
                              ))
                            : null}
                    </React.Fragment>
                );
            })}
            <CoverageNote
                coverage={run.jobsCoverage}
                pageBoundKey="commit.checks.tab.jobsPageBound"
                rejectedKey="commit.checks.tab.jobsRejectedNext"
                url={run.url}
                onOpenUrl={onOpenUrl}
            />
            <FailedScanNote run={run} onRefresh={onRefresh} />
        </div>
    );
}

/** Re-renders once a second while `active` (K14); no timer runs otherwise. */
function useSecondTick(active: boolean): void {
    const [, setTick] = React.useState(0);
    React.useEffect(() => {
        if (!active) return undefined;
        const timer = window.setInterval(() => setTick((tick) => tick + 1), ELAPSED_TICK_MS);
        return () => window.clearInterval(timer);
    }, [active]);
}

/**
 * A run's or job's duration: live elapsed time while it runs, then "usually ~Xm" from the
 * previous successful run (K23) while it is queued or running, and "overdue" past 1.5 times
 * that (K15).
 */
function Timing({
    item,
    now,
}: {
    item: Pick<CiRun, "state" | "startedAt" | "completedAt" | "usualDurationMs">;
    now: number;
}): React.ReactElement {
    const running = item.state === "running";
    const elapsedMs = running && item.startedAt ? now - Date.parse(item.startedAt) : null;
    const unfinished = running || item.state === "queued";
    return (
        <>
            {running ? (
                <span data-testid="ci-elapsed" style={checksStyles.muted}>
                    {formatCiDurationMs(elapsedMs)}
                </span>
            ) : (
                <span style={checksStyles.muted}>
                    {formatCiDuration(item.startedAt, item.completedAt)}
                </span>
            )}
            {unfinished && item.usualDurationMs !== undefined ? (
                <span data-testid="ci-usually" style={checksStyles.muted}>
                    {item.usualDurationMs === null
                        ? t("commit.checks.tab.usuallyUnknown")
                        : t("commit.checks.tab.usually", {
                              duration: formatCiDurationMs(item.usualDurationMs),
                          })}
                </span>
            ) : null}
            {elapsedMs !== null && isOverdue(elapsedMs, item.usualDurationMs) ? (
                <span
                    data-testid="ci-tag-overdue"
                    style={{ ...checksStyles.tag, color: JETBRAINS_UI.color.modified }}
                >
                    {t("commit.checks.tab.overdue")}
                </span>
            ) : null}
        </>
    );
}

/** Red tag on a required job or check that failed or has not finished. */
function BlocksMergeTag(): React.ReactElement {
    return (
        <span
            data-testid="ci-tag-blocks-merge"
            style={{ ...checksStyles.tag, color: JETBRAINS_UI.color.deleted }}
        >
            {t("commit.checks.tab.blocksMerge")}
        </span>
    );
}

const HISTORY_TAGS: Record<CiHistoryTag, { key: string; color: string }> = {
    new: { key: "commit.checks.tab.history.new", color: JETBRAINS_UI.color.deleted },
    still: { key: "commit.checks.tab.history.still", color: JETBRAINS_UI.color.modified },
    fixed: { key: "commit.checks.tab.history.fixed", color: JETBRAINS_UI.color.added },
    unknown: { key: "commit.checks.tab.history.unknown", color: JETBRAINS_UI.color.muted },
};

const NO_ATTEMPTS: readonly CiAttemptHistory[] = [];

/**
 * "new" / "still" / "fixed" / "unknown" against the first parent, "also red on <branch>"
 * against the default branch's tip, named as `origin/HEAD` names it, and "flaky n/m" over the
 * loaded first-parent line (§9). A snapshot the host could not read tags nothing. While the
 * commit's own checks are only partly listed, nothing can be matched (a hidden check may share
 * the name): a failed check is "unknown", with no other tag.
 */
function HistoryTags({
    check,
    current,
    complete,
    history,
    hash,
    attempts,
    attemptsCounted,
    runUrlOf,
    onOpenUrl,
    onRefresh,
}: {
    check: CiHistoryCheck;
    current: readonly CiHistoryCheck[];
    complete: boolean;
    history: CiHistory;
    hash: string | undefined;
    /** The commit's own attempt histories. */
    attempts: readonly CiAttemptHistory[];
    /** The provider lists re-runs; otherwise the flaky tag is an estimate (O3). */
    attemptsCounted: boolean;
    /** The browser link of one of the commit's own runs. */
    runUrlOf: (runId: string) => string | undefined;
    onOpenUrl: (url: string) => void;
    /** Reads the detail again, and with it the line's attempt histories. */
    onRefresh: () => void;
}): React.ReactElement {
    const loadedLine = complete ? history.line : undefined;
    const line = loadedLine ? flakyLineOf(check, current, attempts, loadedLine) : null;
    // A flat check has no logical id, so no attempt history is its own; isolated reds still count.
    const flakyCount = line ? flaky(check.logicalId ?? "", line, attemptsCounted) : null;
    const { partAttempts, attemptsUnread } = attemptCoverageOf(
        check.logicalId,
        attempts,
        loadedLine,
        line,
    );
    const parentItems = history.parent?.items;
    // A partly read snapshot is as unfit to prove a unique name as a partly listed commit is.
    const tag = parentItems
        ? compare(check, current, complete && !history.parent?.partial ? parentItems : [])
        : null;
    const tip = history.defaultBranch;
    const red =
        complete && !tip?.partial && tip?.items && tip.tipHash !== hash
            ? alsoRed(check, current, tip.items)
            : false;
    return (
        <>
            {tag ? (
                <span
                    data-testid={`ci-tag-${tag}`}
                    style={{ ...checksStyles.tag, color: HISTORY_TAGS[tag].color }}
                >
                    {t(HISTORY_TAGS[tag].key)}
                </span>
            ) : null}
            {red && tip ? (
                <span
                    data-testid="ci-tag-also-red"
                    style={{ ...checksStyles.tag, color: JETBRAINS_UI.color.deleted }}
                >
                    {t("commit.checks.tab.history.alsoRed", { branch: tip.name })}
                </span>
            ) : null}
            {flakyCount ? (
                <span
                    data-testid="ci-tag-flaky"
                    title={
                        flakyCount.attemptsCounted
                            ? undefined
                            : t("commit.checks.tab.history.flakyEstimatedTooltip")
                    }
                    style={{ ...checksStyles.tag, color: JETBRAINS_UI.color.modified }}
                >
                    {t(
                        flakyCount.attemptsCounted
                            ? "commit.checks.tab.history.flaky"
                            : "commit.checks.tab.history.flakyEstimated",
                        { n: String(flakyCount.n), m: String(flakyCount.m) },
                    )}
                </span>
            ) : null}
            {partAttempts.map(({ entry, own }, index) => (
                <CoverageNote
                    key={index}
                    coverage={entry.coverage}
                    pageBoundKey="commit.checks.tab.attemptsPageBound"
                    rejectedKey="commit.checks.tab.attemptsRejectedNext"
                    url={own ? runUrlOf(entry.runId) : undefined}
                    onOpenUrl={onOpenUrl}
                    testId="ci-attempts-coverage-note"
                />
            ))}
            {attemptsUnread ? <UnreadAttemptsNote onRefresh={onRefresh} /> : null}
        </>
    );
}

/**
 * What the flaky count could not read for the check (K34). `partAttempts`: each attempt history
 * read in part, the commit's own and every loaded ancestor's, since each leaves the count, and a
 * missing tag, unproven; only the commit's own runs are in this detail, so only their notes may
 * link to a run. `attemptsUnread`: an ancestor with a result for the check whose re-runs could
 * not be read at all (unread, not none). Nothing for a flat check: no attempt history is its own.
 */
function attemptCoverageOf(
    logicalId: string | undefined,
    attempts: readonly CiAttemptHistory[],
    loadedLine: readonly CiHistoryLineCommit[] | undefined,
    line: readonly CiFlakyCommit[] | null,
): { partAttempts: { entry: CiAttemptHistory; own: boolean }[]; attemptsUnread: boolean } {
    if (logicalId === undefined || !loadedLine || !line) {
        return { partAttempts: [], attemptsUnread: false };
    }
    const partAttempts = [
        ...attempts.map((entry) => ({ entry, own: true })),
        ...loadedLine.flatMap((commit) => commit.attempts.map((entry) => ({ entry, own: false }))),
    ].filter(({ entry }) => entry.logicalId === logicalId && entry.coverage !== "full");
    // `line` is the selected commit followed by `loadedLine`, one entry each.
    const attemptsUnread = line.some(
        (entry, index) =>
            index > 0 &&
            loadedLine.at(index - 1)?.attemptsUnavailable === true &&
            isComplete(entry.state),
    );
    return { partAttempts, attemptsUnread };
}

function UnreadAttemptsNote({ onRefresh }: { onRefresh: () => void }): React.ReactElement {
    return (
        <div data-testid="ci-attempts-coverage-note" role="status" style={checksStyles.note}>
            <span>{t("commit.checks.tab.attemptsUnavailable")}</span>
            <button
                type="button"
                style={checksStyles.linkButton}
                // A note inside a job row must not also select the job.
                onClick={(event) => {
                    event.stopPropagation();
                    onRefresh();
                }}
            >
                {t("common.refresh")}
            </button>
        </div>
    );
}

function CoverageNote({
    coverage,
    pageBoundKey,
    rejectedKey,
    url,
    onOpenUrl,
    testId = "ci-coverage-note",
}: {
    coverage: CiCoverage;
    pageBoundKey: string;
    rejectedKey: string;
    url?: string;
    onOpenUrl?: (url: string) => void;
    testId?: string;
}): React.ReactElement | null {
    if (coverage === "full") return null;
    const key = coverage.reason === "pageBound" ? pageBoundKey : rejectedKey;
    return (
        <div data-testid={testId} style={checksStyles.note}>
            <span>{t(key, { count: String(coverage.shown) })}</span>
            {url && onOpenUrl ? (
                <button
                    type="button"
                    style={checksStyles.linkButton}
                    // A note inside a job row must not also select the job.
                    onClick={(event) => {
                        event.stopPropagation();
                        onOpenUrl(url);
                    }}
                >
                    {t("commit.checks.tab.openInBrowser")}
                </button>
            ) : null}
        </div>
    );
}

function FailedScanNote({
    run,
    onRefresh,
}: {
    run: CiRun;
    onRefresh: () => void;
}): React.ReactElement | null {
    const scan = run.failedScan;
    if (!scan || scan.state === "done") return null;
    const key =
        scan.state === "running"
            ? "commit.checks.tab.scanRunning"
            : scan.state === "paused"
              ? "commit.checks.tab.scanPaused"
              : "commit.checks.tab.scanStopped";
    return (
        <div data-testid="ci-scan-note" role="status" style={checksStyles.note}>
            <span>{t(key)}</span>
            {scan.state === "stopped" ? (
                <button type="button" style={checksStyles.linkButton} onClick={onRefresh}>
                    {t("common.refresh")}
                </button>
            ) : null}
        </div>
    );
}

const treeStyle: React.CSSProperties = {
    display: "flex",
    flexDirection: "column",
    padding: "4px 0",
    minWidth: 0,
};

const rowStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 6,
    minHeight: 24,
    paddingRight: 8,
    fontSize: 12,
    whiteSpace: "nowrap",
};

const nameStyle: React.CSSProperties = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    minWidth: 0,
};

const ellipsisStyle: React.CSSProperties = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    minWidth: 0,
};

const groupHeaderStyle: React.CSSProperties = {
    padding: "8px 12px 2px",
    fontSize: 11,
    fontWeight: 600,
    color: JETBRAINS_UI.color.muted,
};
