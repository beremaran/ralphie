import type { GitHubDeliveryPullRequest } from "../github/ports.ts";
import { HandOffReason } from "../issues/domain/decisions.ts";
import { readNativeBlockers } from "../issues/app/native-dependencies.ts";
import type { SessionLimits } from "../agent/sessions.ts";
import type { RoleAssignments } from "../harness/app/roles.ts";
import {
    CANONICAL_HAND_OFF_LABELS,
    handOffTarget,
    renderHandOffComment,
    withDisclaimer,
    type HandOffLabels,
} from "../issues/domain/hand-off.ts";
import {
    isIssueEligible,
    type GitHubIssue,
    type IssueFilters,
} from "../github/domain.ts";
import {
    IssueExecutionOutcomeKind,
    type HaltCause,
    type IssueExecutionContext,
    type IssueExecutionOutcome,
} from "../issues/app/execution-model.ts";
import {
    createIssueQueue,
    IssueQueueState,
    toQueuedIssues,
} from "../issues/domain/queue.ts";
import {
    type ProgressReporterService,
    type ProgressStage,
    type ProgressUpdate,
} from "../progress/ports.ts";
import {
    RUN_STATE_VERSION,
    type RunOutcome,
    type RunState,
    RunStateStatus,
} from "../run/state.ts";
import type { Clock } from "../run/ports.ts";
import {
    holdSessionsWhilePaused,
    makeRunControl,
} from "../run/app/run-control.ts";
import {
    RalphieError,
    errorMessage,
    throwIfAborted,
    RunHaltedError,
} from "../shared/error.ts";
import type {
    IssueSlotLease,
    IssueWorkflow,
    IssueWorkflowRuntime,
    SchedulingLimits,
    WorkflowOptions,
    WorkflowSummary,
    WorkflowTriageOptions,
} from "./ports.ts";
import { runTriagePhase } from "./triage-phase.ts";
import { makeIssueSlotPool } from "./app/issue-slots.ts";

export type { WorkflowOptions, WorkflowSummary } from "./ports.ts";

const unreachableOutcome = (outcome: never): never => {
    throw new RalphieError({
        message: `Unsupported issue execution outcome: ${String(outcome)}.`,
    });
};

const previousDeliveryOutcome = (
    previous: GitHubDeliveryPullRequest,
): IssueExecutionOutcome => {
    if (previous.state === "merged")
        return {
            kind: IssueExecutionOutcomeKind.Completed,
            completion: "already-resolved",
            resolutionSummary: "The issue's delivery pull request was merged.",
            evidence: [previous.url],
        };
    if (previous.state === "open" && !previous.draft)
        return {
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            pullRequestUrl: previous.url,
            pullRequestNumber: previous.number,
            commitSha: previous.headSha,
            reviewCount: 0,
        };
    return {
        kind: IssueExecutionOutcomeKind.HandOff,
        reason: HandOffReason.NeedsHumanJudgment,
        summary: previous.draft
            ? "An earlier run left a draft pull request."
            : "The delivery pull request was closed without merging.",
        evidence: [previous.url],
        questions: [
            "Review the existing pull request and decide how to complete this issue.",
        ],
        route: "hand-off",
    };
};

const noChangeMergePolicy = (
    outcome: IssueExecutionOutcome,
    merge: "auto" | "human" | undefined,
): IssueExecutionOutcome => {
    return outcome.kind === IssueExecutionOutcomeKind.Completed &&
        outcome.completion === "already-resolved" &&
        merge === "human"
        ? {
              kind: IssueExecutionOutcomeKind.HandOff as const,
              reason: HandOffReason.AlreadyResolved,
              summary: outcome.resolutionSummary,
              evidence: outcome.evidence,
              questions: [
                  "Review the evidence and close the issue if it is resolved.",
              ],
              route: "hand-off" as const,
          }
        : outcome;
};

const isQueuedIssueEligible = (
    issue: GitHubIssue,
    filters: IssueFilters,
): boolean =>
    isIssueEligible(issue, filters) && (issue.subIssueCount ?? 0) === 0;

/** Serial caps for runtimes that supply no live reader. */
const fixedSchedulingLimits = (
    options: WorkflowOptions,
): (() => Promise<SchedulingLimits>) => {
    const limits: SchedulingLimits = {
        concurrency: options.concurrency ?? 1,
        maxIssuesInFlight: options.maxIssuesInFlight ?? 4,
    };
    return () => Promise.resolve(limits);
};

const checkCancellation = (signal: AbortSignal | undefined): void =>
    throwIfAborted(signal, "Run cancelled before the next operation started.");

const outcomeMessage = (
    issueNumber: number,
    outcome: IssueExecutionOutcome,
): string => {
    switch (outcome.kind) {
        case IssueExecutionOutcomeKind.AwaitingMerge:
            return `Issue #${issueNumber} awaiting merge: ${outcome.pullRequestUrl}`;
        case IssueExecutionOutcomeKind.Completed:
            return outcome.completion === "already-resolved"
                ? `Issue #${issueNumber} was already resolved.`
                : `Issue #${issueNumber} implemented and pushed.`;
        case IssueExecutionOutcomeKind.HandOff:
            return `Issue #${issueNumber} handed off to ${handOffTarget(outcome.reason)}: ${outcome.summary}`;
        case IssueExecutionOutcomeKind.Failed:
            return `Issue #${issueNumber} failed: ${outcome.message}`;
        case IssueExecutionOutcomeKind.Deferred:
            return `Issue #${issueNumber} deferred, left untouched: ${outcome.reason}`;
        case IssueExecutionOutcomeKind.Skipped:
            return `Issue #${issueNumber} skipped: ${outcome.reason}`;
        case IssueExecutionOutcomeKind.Interrupted:
            return `Issue #${issueNumber} interrupted: the run ended before it finished.`;
    }
};

type RunStateOutcome = RunState["outcomes"][number]["outcome"];
type RunStateHandOffOutcome = Extract<
    RunStateOutcome,
    { readonly kind: IssueExecutionOutcomeKind.HandOff }
>;

const copyHandOffOutcome = (
    outcome: HandOffOutcome,
): RunStateHandOffOutcome => {
    const details = {
        kind: outcome.kind,
        reason: outcome.reason,
        summary: outcome.summary,
        evidence: [...outcome.evidence],
        questions: [...outcome.questions],
        ...(outcome.route === undefined ? {} : { route: outcome.route }),
    };
    if (outcome.artifactPath !== undefined) {
        return { ...details, artifactPath: outcome.artifactPath };
    }
    if (outcome.diagnosticsPath !== undefined) {
        return { ...details, diagnosticsPath: outcome.diagnosticsPath };
    }
    if (outcome.route !== "hand-off") {
        throw new RalphieError({
            message: "Hand-off outcome is missing its persisted location.",
        });
    }
    return { ...details, route: outcome.route };
};

const copySkippedOutcome = (
    outcome: Extract<
        IssueExecutionOutcome,
        { readonly kind: IssueExecutionOutcomeKind.Skipped }
    >,
): RunStateOutcome => ({
    kind: outcome.kind,
    reason: outcome.reason,
});

const copyOutcome = (outcome: IssueExecutionOutcome): RunStateOutcome => {
    switch (outcome.kind) {
        case IssueExecutionOutcomeKind.AwaitingMerge:
            return { ...outcome };
        case IssueExecutionOutcomeKind.Completed:
            return outcome.completion === "already-resolved"
                ? {
                      kind: outcome.kind,
                      completion: outcome.completion,
                      resolutionSummary: outcome.resolutionSummary,
                      evidence: [...outcome.evidence],
                  }
                : {
                      kind: outcome.kind,
                      completion: outcome.completion,
                      commitSha: outcome.commitSha,
                      ...(outcome.reviewCount === undefined
                          ? {}
                          : { reviewCount: outcome.reviewCount }),
                  };
        case IssueExecutionOutcomeKind.HandOff:
            return copyHandOffOutcome(outcome);
        case IssueExecutionOutcomeKind.Skipped:
            return copySkippedOutcome(outcome);
        case IssueExecutionOutcomeKind.Deferred:
            return {
                kind: outcome.kind,
                reason: outcome.reason,
                cause: outcome.cause,
                ...(outcome.resetHint === undefined
                    ? {}
                    : { resetHint: outcome.resetHint }),
            };
        case IssueExecutionOutcomeKind.Failed:
            return {
                kind: outcome.kind,
                message: outcome.message,
            };
        case IssueExecutionOutcomeKind.Interrupted:
            return {
                kind: outcome.kind,
                ...(outcome.reason === undefined
                    ? {}
                    : { reason: outcome.reason }),
            };
    }
    return unreachableOutcome(outcome);
};

type HandOffOutcome = Extract<
    IssueExecutionOutcome,
    { readonly kind: IssueExecutionOutcomeKind.HandOff }
> & {
    readonly route?: "hand-off";
    readonly artifactPath?: string;
    readonly diagnosticsPath?: string;
};

const handOffArtifactDetails = (
    outcome: HandOffOutcome,
): Readonly<Record<string, unknown>> =>
    outcome.artifactPath === undefined
        ? outcome.diagnosticsPath === undefined
            ? {}
            : { diagnosticsPath: outcome.diagnosticsPath }
        : { artifactPath: outcome.artifactPath };

const handOffProgressMessage = (
    issueNumber: number,
    outcome: HandOffOutcome,
): string =>
    `Issue #${issueNumber} handed off to ${handOffTarget(outcome.reason)} ` +
    `(${outcome.reason}): ${outcome.summary}`;

const handOffProgressDetails = (input: {
    readonly outcome: HandOffOutcome;
    readonly current: number;
}): Readonly<Record<string, unknown>> => ({
    reason: input.outcome.reason,
    summary: input.outcome.summary,
    evidence: [...input.outcome.evidence],
    questions: [...input.outcome.questions],
    ...(input.outcome.route === undefined
        ? {}
        : { route: input.outcome.route }),
    ...handOffArtifactDetails(input.outcome),
    queuePosition: input.current,
});

type ProgressContext = Omit<ProgressUpdate, "stage" | "status" | "message">;

type TrackedSuccess = {
    readonly message: string;
    readonly details?: Readonly<Record<string, unknown>>;
};

const track = async <Result>(
    progress: ProgressReporterService,
    stage: ProgressStage,
    startedMessage: string,
    operation: () => Promise<Result>,
    succeededMessage: string | ((result: Result) => string | TrackedSuccess),
    context: ProgressContext = {},
): Promise<Result> => {
    await progress.emit({
        ...context,
        stage,
        status: "started",
        message: startedMessage,
    });
    try {
        const result = await operation();
        const succeeded =
            typeof succeededMessage === "function"
                ? succeededMessage(result)
                : succeededMessage;
        await progress.emit({
            ...context,
            stage,
            status: "succeeded",
            ...(typeof succeeded === "string"
                ? { message: succeeded }
                : succeeded),
        });
        return result;
    } catch (error) {
        await progress.emit({
            ...context,
            stage,
            status: "failed",
            message: `${startedMessage.replace(/\.{3}$/, "")} failed: ${errorMessage(error)}`,
        });
        throw error;
    }
};

const summarize = (
    runId: string,
    outcomes: WorkflowSummary["outcomes"],
): WorkflowSummary => {
    const counts = Object.fromEntries(
        Object.values(IssueExecutionOutcomeKind).map((kind) => [kind, 0]),
    ) as Record<IssueExecutionOutcomeKind, number>;
    for (const { outcome } of outcomes) counts[outcome.kind] += 1;
    return { runId, outcomes, counts };
};

const routeSummary = (
    outcomes: WorkflowSummary["outcomes"],
): ReadonlyArray<{ readonly issueNumber: number; readonly route: string }> =>
    outcomes.flatMap(({ issueNumber, outcome }) =>
        outcome.kind === IssueExecutionOutcomeKind.HandOff
            ? [{ issueNumber, route: "hand-off" }]
            : [],
    );

type WorkflowCheckout = NonNullable<RunState["checkout"]>;
type WorkflowOutcomeEntry = WorkflowSummary["outcomes"][number];

/** The active stage of one issue that is in flight. */
type ActiveIssueStage = NonNullable<RunState["activeIssue"]>["stage"];

/**
 * One issue the scheduler holds from the moment it leaves the queue until its
 * outcome is final. `restore` rolls the shared checkout back to where this
 * issue started; it stays set so an interrupted issue can still be restored.
 */
type InFlightIssue = {
    issue: GitHubIssue;
    stage: ActiveIssueStage;
    restore?: () => Promise<void>;
};

/** Runs async operations one at a time, in call order; a failure reaches only its caller. */
const serialRunner = () => {
    let tail: Promise<unknown> = Promise.resolve();
    return <Result>(operation: () => Promise<Result>): Promise<Result> => {
        const next = tail.then(operation);
        tail = next.catch(() => undefined);
        return next;
    };
};

const copyIssue = (issue: GitHubIssue) => ({
    ...issue,
    labels: [...issue.labels],
    ...(issue.comments === undefined
        ? {}
        : {
              comments: issue.comments.map((comment) => ({
                  ...comment,
              })),
          }),
});

type PersistWorkflowStateInput = {
    readonly stateStore: IssueWorkflowRuntime["runStateStore"];
    readonly statePath: string;
    readonly queue: ReturnType<typeof createIssueQueue>;
    readonly inFlight: ReadonlyMap<number, InFlightIssue>;
    readonly actualRunId: string;
    readonly repository: string;
    readonly branch: string;
    readonly roles: RoleAssignments;
    readonly outcomes: ReadonlyArray<WorkflowOutcomeEntry>;
    readonly clock: Clock;
    readonly checkout: WorkflowCheckout;
    readonly stopRequested: boolean;
    readonly runOutcome: RunOutcome | undefined;
};

/**
 * Every issue in flight is saved as pending exactly once. The stage is saved
 * only while a single issue is in flight; the stages of several are recovered
 * from their pending entries, which is the contract run state has today.
 */
const persistWorkflowState = async (
    input: PersistWorkflowStateInput,
    status: RunStateStatus,
): Promise<void> => {
    const snapshot = input.queue.snapshot();
    const pending = snapshot.pending.map(({ issue }) => copyIssue(issue));
    for (const { issue } of input.inFlight.values()) {
        if (!pending.some(({ number }) => number === issue.number)) {
            pending.unshift(copyIssue(issue));
        }
    }
    const active = [...input.inFlight.values()];
    const processedCount =
        active.length > 0
            ? Math.max(0, snapshot.processedCount - active.length)
            : snapshot.processedCount;
    const [onlyActive] = active;
    await input.stateStore.save(input.statePath, {
        version: RUN_STATE_VERSION,
        status,
        runId: input.actualRunId,
        repository: input.repository,
        branch: input.branch,
        roles: input.roles,
        queue: {
            pending,
            completedIssueNumbers: [...snapshot.completedIssueNumbers],
            processedCount,
        },
        outcomes: input.outcomes.map(({ issueNumber, outcome }) => ({
            issueNumber,
            outcome: copyOutcome(outcome),
        })),
        ...(active.length === 1 && onlyActive !== undefined
            ? {
                  activeIssue: {
                      issueNumber: onlyActive.issue.number,
                      stage: onlyActive.stage,
                  },
              }
            : {}),
        checkout: input.checkout,
        ...(input.stopRequested ? { stopRequested: true } : {}),
        ...(input.runOutcome === undefined
            ? {}
            : { runOutcome: input.runOutcome }),
        updatedAt: input.clock.now().toISOString(),
    });
};

type WorkflowIssueContext = {
    readonly issue: GitHubIssue;
    readonly current: number;
    readonly total: number;
    readonly issueBaseCheckout: WorkflowCheckout;
};

/**
 * Dependency-blocked issues are never handed to the executor, so no agent
 * session can report them. Record them as skipped outcomes naming each open
 * dependency instead of failing the run with a bare "blocked by open
 * dependencies" error. Blocked issues stay pending in the persisted queue and
 * become ready when live reads show their native blockers are closed.
 */
type DependencyBlockedHandlers = {
    readonly queue: ReturnType<typeof createIssueQueue>;
    readonly recordIssueOutcome: (
        issueNumber: number,
        outcome: IssueExecutionOutcome,
    ) => void;
    readonly emitBlockedSkip: (
        issue: GitHubIssue,
        reason: string,
    ) => Promise<void>;
    readonly persistState: (status: RunStateStatus) => Promise<void>;
};

const handleDependencyBlockedQueue = async (
    handlers: DependencyBlockedHandlers,
): Promise<void> => {
    for (const { issue, blockedReason } of handlers.queue.snapshot().pending) {
        if (blockedReason === undefined) continue;
        handlers.recordIssueOutcome(issue.number, {
            kind: IssueExecutionOutcomeKind.Skipped,
            reason: blockedReason,
        });
        await handlers.emitBlockedSkip(issue, blockedReason);
        await handlers.persistState(RunStateStatus.Active);
    }
};

type RepositoryCheckout = {
    readonly repository: string;
    readonly repositoryPath: string;
    readonly branch: string;
};

type WorkflowConfiguration = {
    readonly repo: string;
    readonly requestedBranch?: string;
    readonly issueFilters: IssueFilters;
    readonly roles: RoleAssignments;
    readonly sessionLimits?: SessionLimits;
    readonly verificationCommands: ReadonlyArray<string>;
    readonly implementationAttempts?: number;
    readonly reviewRounds?: number;
    readonly verificationFixes?: number;
    readonly workspace: string;
    readonly signal?: AbortSignal;
    readonly handOffLabels: HandOffLabels;
    readonly triage?: WorkflowTriageOptions;
    readonly actualRunId: string;
    readonly statePath: string;
};

type WorkflowLifecycle = {
    readonly inFlight: ReadonlyMap<number, InFlightIssue>;
    persistCancellationState?: () => Promise<void>;
};

const makeWorkflowConfiguration = (
    options: WorkflowOptions,
    statePath: string,
): WorkflowConfiguration => {
    const {
        repo,
        branch: requestedBranch,
        issueFilters,
        roles,
        sessionLimits,
        verificationCommands = [],
        implementationAttempts,
        reviewRounds,
        verificationFixes,
        workspace,
        signal,
        runId,
        handOffLabels = CANONICAL_HAND_OFF_LABELS,
        triage,
    } = options;
    return {
        repo,
        requestedBranch,
        issueFilters,
        roles,
        ...(sessionLimits === undefined ? {} : { sessionLimits }),
        verificationCommands,
        implementationAttempts,
        reviewRounds,
        verificationFixes,
        workspace,
        signal,
        handOffLabels,
        ...(triage === undefined ? {} : { triage }),
        actualRunId: runId,
        statePath,
    };
};

/** The pending queue as presentation code needs it: number and title only. */
const queueDisplayIssues = (
    queue: ReturnType<typeof createIssueQueue>,
): ReadonlyArray<{ readonly number: number; readonly title: string }> =>
    queue.snapshot().pending.map(({ issue }) => ({
        number: issue.number,
        title: issue.title,
    }));

const summaryMessage = (
    prefix: string,
    counts: Readonly<Record<IssueExecutionOutcomeKind, number>>,
): string =>
    `${prefix}: ${counts.completed} completed, ${counts[IssueExecutionOutcomeKind.AwaitingMerge]} awaiting merge, ` +
    `${counts[IssueExecutionOutcomeKind.HandOff]} hand-off, ` +
    `${counts.skipped} skipped, ${counts.deferred} deferred, ${counts.failed} failed.`;

/** What the operator must do about each halt cause. */
const HALT_ADVICE: Readonly<Record<HaltCause, string>> = {
    transient:
        "A harness limit or outage stopped the run; retry once it clears",
    auth: "The harness credentials are missing or expired; sign in again",
    model: "The configured model is unknown or unavailable; correct the model configuration before retrying",
    checkout_unreadable:
        "A session could not read the checkout, so its decision would have been blind; fix the harness's read-only access before retrying",
};

/** Halt causes a rerun cannot clear; they exit `1` instead of `75`. */
const CONFIGURATION_HALTS: ReadonlyArray<HaltCause> = [
    "model",
    "checkout_unreadable",
];

/** The final message of a run halted by an environmental failure. */
const haltMessage = (
    issueNumber: number,
    outcome: Extract<
        IssueExecutionOutcome,
        { readonly kind: IssueExecutionOutcomeKind.Deferred }
    >,
    counts: Readonly<Record<IssueExecutionOutcomeKind, number>>,
): string => {
    const cause = HALT_ADVICE[outcome.cause];
    const reset =
        outcome.resetHint === undefined
            ? ""
            : ` The limit resets ${outcome.resetHint}.`;
    return (
        `Run halted at issue #${issueNumber}, which was left untouched ` +
        `(no hand-off, labels unchanged): ${outcome.reason} ${cause}.${reset} ` +
        `${counts.completed} completed, ` +
        `${counts[IssueExecutionOutcomeKind.HandOff]} hand-off, ` +
        `${counts.failed} failed before the halt.`
    );
};

const emitRunStarted = async (
    progress: ProgressReporterService,
    config: WorkflowConfiguration,
): Promise<void> => {
    await progress.emit({
        stage: "run",
        status: "info",
        message: `Ralphie started for ${config.repo} on ${config.requestedBranch ?? "default branch"}.`,
        details: {
            repository: config.repo,
            ...(config.requestedBranch === undefined
                ? {}
                : { branch: config.requestedBranch }),
            workspace: config.workspace,
            roles: config.roles,
            runId: config.actualRunId,
        },
    });
};

const emitRunSucceeded = async (
    progress: ProgressReporterService,
    config: WorkflowConfiguration,
    summary: WorkflowSummary,
): Promise<void> => {
    await progress.emit({
        stage: "run",
        status: "succeeded",
        message: summaryMessage("Run completed", summary.counts),
        details: {
            runId: summary.runId,
            counts: summary.counts,
            routes: routeSummary(summary.outcomes),
            awaitingMerge: summary.outcomes.filter(
                ({ outcome }) =>
                    outcome.kind === IssueExecutionOutcomeKind.AwaitingMerge,
            ),
            statePath: config.statePath,
        },
    });
};

/** Restores every interrupted issue's checkout; returns the first failure. */
const restoreInFlightCheckouts = async (
    inFlight: ReadonlyMap<number, InFlightIssue>,
): Promise<unknown> => {
    let failure: unknown;
    for (const { restore } of inFlight.values()) {
        if (restore === undefined) continue;
        try {
            await restore();
        } catch (error) {
            failure ??= error;
        }
    }
    return failure;
};

/** The outcome of an issue that End cut; GitHub is left untouched for it. */
const interruptedOutcome = {
    kind: IssueExecutionOutcomeKind.Interrupted,
    reason: "Run ended before the issue finished.",
} as const;

const cancellationError = async (
    error: unknown,
    config: WorkflowConfiguration,
    lifecycle: WorkflowLifecycle,
): Promise<unknown> => {
    if (!config.signal?.aborted) return error;
    const restoreError = await restoreInFlightCheckouts(lifecycle.inFlight);
    if (lifecycle.persistCancellationState !== undefined) {
        await lifecycle.persistCancellationState();
    }
    return new RalphieError({
        message:
            restoreError === undefined
                ? "Run cancelled; active checkout was preserved and resumable state was saved."
                : "Run cancelled; resumable state was saved but active checkout restoration failed.",
        cause: restoreError ?? error,
    });
};

const emitRunFailed = async (
    progress: ProgressReporterService,
    config: WorkflowConfiguration,
    error: unknown,
): Promise<void> => {
    await progress.emit({
        stage: "run",
        status: "failed",
        message: `Run failed: ${errorMessage(error)}`,
        details: {
            runId: config.actualRunId,
            statePath: config.statePath,
        },
    });
};

/** Moves an in-flight issue to its next active stage. */
const stageIssue = (
    inFlight: ReadonlyMap<number, InFlightIssue>,
    issueNumber: number,
    stage: ActiveIssueStage,
): void => {
    const record = inFlight.get(issueNumber);
    if (record !== undefined) record.stage = stage;
};

/** Rolls back one in-flight issue's checkout, if it has one. */
const restoreIssue = async (
    inFlight: ReadonlyMap<number, InFlightIssue>,
    issueNumber: number,
): Promise<void> => {
    const restore = inFlight.get(issueNumber)?.restore;
    if (restore !== undefined) await restore();
};

/**
 * The slot-acquiring function for one run: the process-wide pool and live
 * limits when the runtime supplies them, otherwise a fresh pool with the
 * options' caps.
 */
const slotAcquirer = (
    runtime: IssueWorkflowRuntime,
    options: WorkflowOptions,
    runId: string,
    signal: AbortSignal | undefined,
): (() => Promise<IssueSlotLease>) => {
    const slots = runtime.issueSlots ?? makeIssueSlotPool();
    const limits = runtime.schedulingLimits ?? fixedSchedulingLimits(options);
    return () =>
        slots.acquire({
            runId,
            limits,
            ...(signal === undefined ? {} : { signal }),
        });
};

/** What the issue scheduler needs from one run. */
type IssueTaskInput = {
    readonly queue: ReturnType<typeof createIssueQueue>;
    readonly acquireSlot: () => Promise<IssueSlotLease>;
    readonly signal: AbortSignal | undefined;
    /** Admission waits here while the run is paused. */
    readonly waitWhilePaused: () => Promise<void>;
    readonly processIssue: (issue: GitHubIssue) => Promise<void>;
    /** True once an issue halted the run; no further issue starts. */
    readonly stopRequested: () => boolean;
};

/**
 * Starts eligible issues in queue order while slots are free. With nothing
 * eligible it waits for a running issue, since that finish may release blocked
 * dependents. A fault or halt stops admissions; started issues settle before
 * this returns, and the first fault is rethrown.
 */
const runIssueTasks = async (input: IssueTaskInput): Promise<void> => {
    const tasks = new Set<Promise<void>>();
    let fault: { readonly error: unknown } | undefined;
    const stopped = (): boolean => fault !== undefined || input.stopRequested();

    const startTask = (issue: GitHubIssue, lease: IssueSlotLease): void => {
        const task: Promise<void> = input
            .processIssue(issue)
            .catch((error: unknown) => {
                fault ??= { error };
            })
            .finally(() => {
                lease.release();
                tasks.delete(task);
            });
        tasks.add(task);
    };

    /** Returns false when admissions should stop. */
    const admitNext = async (): Promise<boolean> => {
        checkCancellation(input.signal);
        if (input.queue.state() !== IssueQueueState.Ready) {
            if (tasks.size === 0) return false;
            await Promise.race(tasks);
            return true;
        }
        const lease = await input.acquireSlot();
        await input.waitWhilePaused();
        const next = stopped() ? undefined : input.queue.next();
        if (next === undefined) {
            lease.release();
            return !stopped();
        }
        startTask(next, lease);
        return true;
    };

    try {
        while (!stopped() && (await admitNext())) {
            // Each iteration either starts an issue or waits for one to finish.
        }
    } catch (error) {
        fault ??= { error };
    }
    while (tasks.size > 0) await Promise.all([...tasks]);
    if (fault !== undefined) throw fault.error;
};

/** The issue that halted a run, and the deferral that did it. */
type HaltedRun = {
    readonly issueNumber: number;
    readonly outcome: Extract<
        IssueExecutionOutcome,
        { readonly kind: IssueExecutionOutcomeKind.Deferred }
    >;
};

/** A halt, or any failed issue, fails the run after its state is saved. */
const throwIfRunFailed = (
    halted: HaltedRun | undefined,
    summary: WorkflowSummary,
): void => {
    if (halted !== undefined) {
        const HaltError = CONFIGURATION_HALTS.includes(halted.outcome.cause)
            ? RalphieError
            : RunHaltedError;
        throw new HaltError({
            message: haltMessage(
                halted.issueNumber,
                halted.outcome,
                summary.counts,
            ),
        });
    }
    if (summary.counts.failed > 0) {
        throw new RalphieError({
            message: summaryMessage(
                "Run drained with issue failures",
                summary.counts,
            ),
        });
    }
};

/** Run Ralphie using an explicit dependency object. */
export const workflow = async (
    options: WorkflowOptions,
    runtime: IssueWorkflowRuntime,
): Promise<WorkflowSummary> => {
    const {
        clock,
        layout,
        progress,
        runStateStore: stateStore,
        workspace: workspaceService,
        githubConnection,
        githubIssues,
        githubIssueRelationships,
        githubIssueMutations: issueMutations,
        githubHandOff: handOffService,
        githubTriage,
        triage: triageService,
        gitRepository: repository,
        gitRepositoryInvariant: invariantService,
        gitIssueCheckpoint: checkpoints,
        issueExecutor: normalIssueExecutor,
        harness,
    } = runtime;
    const control = runtime.runControl ?? makeRunControl();
    if (options.signal?.aborted === true) control.end();
    options.signal?.addEventListener("abort", () => control.end(), {
        once: true,
    });
    const runSignal =
        options.signal === undefined
            ? control.signal
            : AbortSignal.any([options.signal, control.signal]);
    const config = makeWorkflowConfiguration(
        { ...options, workspace: layout.runWorkspace, signal: runSignal },
        layout.statePath,
    );
    const {
        repo,
        requestedBranch,
        issueFilters,
        roles,
        workspace,
        signal,
        handOffLabels,
        triage: triageOptions,
        actualRunId,
        statePath,
    } = config;
    await emitRunStarted(progress, config);

    const inFlight = new Map<number, InFlightIssue>();
    let persistCancellationState: (() => Promise<void>) | undefined;
    /** Set once the run has ended; saved with every later state write. */
    let runOutcome: RunOutcome | undefined;

    const run = async (): Promise<WorkflowSummary> => {
        checkCancellation(signal);
        let checkout: WorkflowCheckout;

        const prepareWorkspaceAndIssues = async () => {
            await track(
                progress,
                "workspace-cleanup",
                `Removing existing workspace ${workspace}...`,
                () => workspaceService.remove(workspace),
                `Existing workspace removed: ${workspace}.`,
            );

            await track(
                progress,
                "workspace-preparation",
                `Preparing workspace ${workspace}...`,
                () => workspaceService.prepare(workspace),
                `Workspace ready: ${workspace}.`,
            );

            await track(
                progress,
                "github-authentication",
                "Checking GitHub authentication...",
                () => githubConnection.connect(),
                "GitHub authentication verified.",
            );
            checkCancellation(signal);

            await track(
                progress,
                "git-verification",
                "Checking Git installation...",
                () => repository.verifyInstalled(),
                "Git installation verified.",
            );
            checkCancellation(signal);

            const prepared = await track(
                progress,
                "repository-preparation",
                `Preparing ${repo} on ${requestedBranch ?? "main/master"}...`,
                () =>
                    repository.prepare(
                        repo,
                        requestedBranch,
                        workspace,
                        layout.clonePath,
                        signal,
                    ),
                (result) => `Repository ready: ${result.path}.`,
                {
                    details: {
                        repository: repo,
                        ...(requestedBranch === undefined
                            ? {}
                            : { branch: requestedBranch }),
                        workspace,
                    },
                },
            );
            checkCancellation(signal);

            const discoveredIssues = await track(
                progress,
                "issue-discovery",
                "Fetching matching open issues...",
                () => githubIssues.listOpen(repo, issueFilters),
                (result) =>
                    result.length === 0
                        ? "No open issues match the current filters."
                        : `Found ${result.length} matching open issues.`,
                { details: { filters: issueFilters } },
            );
            checkCancellation(signal);

            return {
                prepared,
                branch: prepared.branch,
                discoveredIssues,
            };
        };

        const makeQueue = (initialIssues: ReadonlyArray<GitHubIssue>) =>
            createIssueQueue(toQueuedIssues(initialIssues));

        const prepareRunState = async (input: {
            readonly prepared: Awaited<ReturnType<typeof repository.prepare>>;
            readonly branch: string;
            readonly discoveredIssues: ReadonlyArray<GitHubIssue>;
        }) => {
            const { prepared, discoveredIssues } = input;
            const repositoryCheckouts: ReadonlyArray<RepositoryCheckout> = [
                {
                    repository: repo,
                    repositoryPath: prepared.path,
                    branch: prepared.branch,
                },
            ];
            const captureCheckout = () =>
                invariantService.capture(prepared.path, signal);
            checkout = await captureCheckout();
            const queue = makeQueue(discoveredIssues);
            await progress.emit({
                stage: "issue-queue",
                status: "info",
                message: `Issue queue ready with ${queue.pendingCount()} ${queue.pendingCount() === 1 ? "issue" : "issues"}.`,
                details: { issues: queueDisplayIssues(queue) },
            });
            return { repositoryCheckouts, captureCheckout, queue };
        };

        const prepareWorkflow = async () => {
            const preparedInput = await prepareWorkspaceAndIssues();
            const { repositoryCheckouts, captureCheckout, queue } =
                await prepareRunState(preparedInput);
            const { prepared, branch } = preparedInput;
            const outcomes: Array<WorkflowOutcomeEntry> = [];

            const persistQueued = serialRunner();
            const persistState = (status: RunStateStatus): Promise<void> =>
                persistQueued(() =>
                    persistWorkflowState(
                        {
                            stateStore,
                            statePath,
                            queue,
                            inFlight,
                            actualRunId,
                            repository: repo,
                            branch,
                            roles,
                            outcomes,
                            clock,
                            checkout,
                            stopRequested: control.snapshot().stopRequested,
                            runOutcome,
                        },
                        status,
                    ),
                );
            persistCancellationState = () =>
                persistState(RunStateStatus.Active);
            await persistState(RunStateStatus.Active);
            const issueExecutor = normalIssueExecutor;
            return {
                prepared,
                branch,
                repositoryCheckouts,
                captureCheckout,
                queue,
                outcomes,
                persistState,
                issueExecutor,
                discoveredIssues: preparedInput.discoveredIssues,
            };
        };

        const {
            prepared,
            branch,
            repositoryCheckouts,
            captureCheckout,
            queue,
            outcomes,
            persistState,
            issueExecutor,
        } = await prepareWorkflow();

        const restoreIssueCheckout =
            (issueBaseCheckout: WorkflowCheckout): (() => Promise<void>) =>
            async () => {
                await Promise.all(
                    repositoryCheckouts.map((issueRepository) =>
                        checkpoints.restore(issueRepository.repositoryPath, {
                            branch: issueBaseCheckout.branch,
                            sha: issueBaseCheckout.head,
                        }),
                    ),
                );
            };

        const captureHandOffCheckout = async (
            issueContext: WorkflowIssueContext,
        ): Promise<WorkflowCheckout> => {
            void issueContext;
            return await captureCheckout();
        };

        /**
         * End cuts the sessions. A cut surfaces as a thrown error or as a failure
         * or halt, and those end the issue interrupted. A result that already
         * settled (completed, awaiting merge, hand-off) is honored, since its
         * mutations may have started.
         */
        const executeOrInterrupt = async (
            issueContext: WorkflowIssueContext,
        ): Promise<IssueExecutionOutcome> => {
            try {
                const executed = await executeIssue(issueContext);
                const cut =
                    executed.kind === IssueExecutionOutcomeKind.Failed ||
                    executed.kind === IssueExecutionOutcomeKind.Deferred;
                return signal?.aborted === true && cut
                    ? interruptedOutcome
                    : executed;
            } catch (error) {
                if (signal?.aborted === true) return interruptedOutcome;
                throw error;
            }
        };

        const acquireSlot = slotAcquirer(runtime, options, actualRunId, signal);
        /** Worktree creation and removal share one clone, so they run in turn. */
        const gitQueued = serialRunner();
        /** Blocker reconciliation rewrites the queue; passes run in turn. */
        const reconcileQueued = serialRunner();
        /** Counts finished issues so a blocker closed mid-lookup is rechecked. */
        let completions = 0;

        const queueTotalFor = (current: number): number =>
            current + queue.pendingCount();

        const emitBlockedSkip = async (
            issue: GitHubIssue,
            reason: string,
        ): Promise<void> => {
            await progress.emit({
                stage: "issue-queue",
                status: "skipped",
                message: reason,
                issue: { number: issue.number, title: issue.title },
            });
        };

        const prepareIssue = async (
            issue: GitHubIssue,
        ): Promise<WorkflowIssueContext> => {
            const current = queue.processedCount();
            const total = queueTotalFor(current);
            const issueBaseCheckout = { ...checkout };
            inFlight.set(issue.number, {
                issue,
                stage: "issue-execution",
                restore: restoreIssueCheckout(issueBaseCheckout),
            });
            await persistState(RunStateStatus.Active);
            return {
                issue,
                current,
                total,
                issueBaseCheckout,
            };
        };

        const executionContextFor = (
            issue: GitHubIssue,
        ): IssueExecutionContext => ({
            issue,
            merge: options.merge ?? "auto",
            repository: repo,
            repositoryPath: layout.issueWorktreePath(issue.number),
            targetBranch: branch,
            workspace,
            runId: actualRunId,
            runLayout: layout,
            agent: {
                harness: holdSessionsWhilePaused(harness, control),
                roles,
                ...(config.sessionLimits === undefined
                    ? {}
                    : { limits: config.sessionLimits }),
            },
            repositoryInvariant: invariantService,
            verificationCommands: config.verificationCommands,
            implementationAttempts: config.implementationAttempts,
            reviewRounds: config.reviewRounds,
            verificationFixes: config.verificationFixes,
            signal,
            intakeLabels: issueFilters.labels,
        });

        const executeIssue = async (
            issueContext: WorkflowIssueContext,
        ): Promise<IssueExecutionOutcome> => {
            return await track(
                progress,
                "issue-execution",
                `Executing #${issueContext.issue.number} ${issueContext.issue.title}...`,
                () =>
                    issueExecutor.execute(
                        executionContextFor(issueContext.issue),
                    ),
                (result) => outcomeMessage(issueContext.issue.number, result),
                {
                    issue: {
                        number: issueContext.issue.number,
                        title: issueContext.issue.title,
                    },
                    current: issueContext.current,
                    total: issueContext.total,
                },
            );
        };

        const closeCompletedIssue = async (
            issueContext: WorkflowIssueContext,
            outcome: Extract<
                IssueExecutionOutcome,
                { readonly kind: IssueExecutionOutcomeKind.Completed }
            >,
        ): Promise<void> => {
            if (outcome.completion === "already-resolved") {
                await githubTriage.explainImplemented(
                    repo,
                    issueContext.issue.number,
                    withDisclaimer(
                        [outcome.resolutionSummary, ...outcome.evidence].join(
                            "\n\n",
                        ),
                    ),
                );
            }
            await track(
                progress,
                "issue-closure",
                `Closing issue #${issueContext.issue.number} as completed...`,
                () =>
                    issueMutations.close(
                        repo,
                        issueContext.issue.number,
                        "completed",
                    ),
                `Issue #${issueContext.issue.number} closed as completed.`,
                {
                    issue: {
                        number: issueContext.issue.number,
                        title: issueContext.issue.title,
                    },
                    details: { completion: outcome.completion },
                },
            );
        };

        const completeIssue = async (
            issueContext: WorkflowIssueContext,
            outcome: IssueExecutionOutcome,
        ): Promise<void> => {
            if (outcome.kind !== IssueExecutionOutcomeKind.Completed) return;
            checkout = await captureCheckout();
            stageIssue(inFlight, issueContext.issue.number, "issue-closure");
            await persistState(RunStateStatus.Active);
            await closeCompletedIssue(issueContext, outcome);
        };

        const completeQueueItem = (
            issueNumber: number,
            outcome: IssueExecutionOutcome,
        ): void => {
            if (outcome.kind === IssueExecutionOutcomeKind.Completed) {
                queue.complete(issueNumber);
            }
        };

        const emitHandOffEvent = async (
            issueContext: Pick<
                WorkflowIssueContext,
                "issue" | "current" | "total"
            >,
            outcome: HandOffOutcome,
        ): Promise<void> => {
            await progress.emit({
                issue: {
                    number: issueContext.issue.number,
                    title: issueContext.issue.title,
                },
                current: issueContext.current,
                total: issueContext.total,
                stage: "hand-off",
                status: "hand-off",
                message: handOffProgressMessage(
                    issueContext.issue.number,
                    outcome,
                ),
                details: handOffProgressDetails({
                    outcome,
                    current: issueContext.current,
                }),
            });
        };

        const publishHandOff = async (
            issueNumber: number,
            outcome: HandOffOutcome,
        ): Promise<void> => {
            const target = handOffTarget(outcome.reason);
            const delivery = await runtime.githubPullRequests?.lookupByBranch(
                repo,
                `ralphie/issue-${issueNumber}`,
                branch,
            );
            const openPullRequest =
                delivery?.state === "open" ? delivery : undefined;
            await track(
                progress,
                "hand-off",
                `Handing off issue #${issueNumber} to ${target}...`,
                () =>
                    handOffService.handOff(repo, issueNumber, {
                        body: renderHandOffComment({
                            reason: outcome.reason,
                            summary: outcome.summary,
                            evidence:
                                openPullRequest === undefined
                                    ? outcome.evidence
                                    : [
                                          ...outcome.evidence,
                                          `Pull request: ${openPullRequest.url}`,
                                      ],
                            questions: outcome.questions,
                            ...(openPullRequest === undefined
                                ? {
                                      diagnosticsPath:
                                          outcome.diagnosticsPath ??
                                          outcome.artifactPath ??
                                          statePath,
                                  }
                                : {}),
                        }),
                        label: handOffLabels[target],
                        replaceLabels: handOffLabels.replaces,
                    }),
                (result) =>
                    `Issue #${issueNumber} handed off to ${target} (${result.comment} comment).`,
                { issue: { number: issueNumber, title: "Hand-off" } },
            );
        };

        /** Rolls back and forgets only this issue; siblings keep their worktrees. */
        const handleFailedIssue = async (
            issueContext: WorkflowIssueContext,
        ): Promise<void> => {
            const issueNumber = issueContext.issue.number;
            checkout = await captureCheckout();
            stageIssue(inFlight, issueNumber, "issue-execution");
            await persistState(RunStateStatus.Active);
            await restoreIssue(inFlight, issueNumber);
            inFlight.delete(issueNumber);
            checkout = await captureCheckout();
            await persistState(RunStateStatus.Active);
        };

        const handleHandOffIssue = async (
            issueContext: WorkflowIssueContext,
            outcome: Extract<
                IssueExecutionOutcome,
                { readonly kind: IssueExecutionOutcomeKind.HandOff }
            >,
        ): Promise<void> => {
            checkout = await captureHandOffCheckout(issueContext);
            await emitHandOffEvent(issueContext, outcome);
            await publishHandOff(issueContext.issue.number, outcome);
            stageIssue(inFlight, issueContext.issue.number, "hand-off");
            await persistState(RunStateStatus.Active);
        };

        const finishSuccessfulIssue = async (
            issueContext: WorkflowIssueContext,
        ): Promise<void> => {
            inFlight.delete(issueContext.issue.number);
            checkout = await captureCheckout();
            await persistState(RunStateStatus.Active);
        };

        const refreshQueue = async (): Promise<void> => {
            const refreshed = await track(
                progress,
                "issue-discovery",
                "Refreshing issue list...",
                () => githubIssues.listOpen(repo, issueFilters),
                (result) => `Refreshed ${result.length} matching open issues.`,
            );
            const added = queue.refresh(toQueuedIssues(refreshed));
            await progress.emit({
                stage: "issue-queue",
                status: "info",
                message: `Issue queue refreshed; added ${added} new issues.`,
                details: {
                    added,
                    pending: queue.pendingCount(),
                    issues: queueDisplayIssues(queue),
                },
            });
            await persistState(RunStateStatus.Active);
        };

        const recordIssueOutcome = (
            issueNumber: number,
            outcome: IssueExecutionOutcome,
        ): void => {
            const entry = { issueNumber, outcome };
            const existingIndex = outcomes.findIndex(
                (existing) => existing.issueNumber === issueNumber,
            );
            if (existingIndex === -1) {
                outcomes.push(entry);
                return;
            }
            outcomes.splice(existingIndex, 1, entry);
        };

        const finalizeIssue = async (
            issueContext: WorkflowIssueContext,
            outcome: IssueExecutionOutcome,
        ): Promise<void> => {
            recordIssueOutcome(issueContext.issue.number, outcome);
            if (outcome.kind === IssueExecutionOutcomeKind.Failed) {
                await handleFailedIssue(issueContext);
                return;
            }
            if (outcome.kind === IssueExecutionOutcomeKind.Deferred) {
                halted = { issueNumber: issueContext.issue.number, outcome };
                await handleFailedIssue(issueContext);
                return;
            }
            if (outcome.kind === IssueExecutionOutcomeKind.HandOff) {
                await handleHandOffIssue(issueContext, outcome);
                await finishSuccessfulIssue(issueContext);
                return;
            }
            await completeIssue(issueContext, outcome);
            completeQueueItem(issueContext.issue.number, outcome);
            await finishSuccessfulIssue(issueContext);
        };

        /** Opt-in AFK triage; promoted issues join the queue before it runs. */
        const triageBeforeQueue = async (): Promise<void> => {
            if (triageOptions === undefined) return;
            const { promoted } = await runTriagePhase({
                repo,
                labels: triageOptions.labels,
                requireLabels: triageOptions.requireLabels,
                issueFilters,
                signal,
                progress,
                githubIssues,
                githubIssueMutations: issueMutations,
                githubTriage,
                triage: triageService,
                acquireSlot,
                contextFor: executionContextFor,
                handOff: async (issue, outcome) => {
                    const current = queue.processedCount();
                    await emitHandOffEvent(
                        { issue, current, total: queueTotalFor(current) },
                        outcome,
                    );
                    await publishHandOff(issue.number, outcome);
                },
                record: recordIssueOutcome,
                persist: () => persistState(RunStateStatus.Active),
            });
            if (promoted.length > 0) await refreshQueue();
        };

        const blockerReason = async (
            issue: GitHubIssue,
        ): Promise<string | undefined> =>
            (
                await readNativeBlockers(
                    githubIssueRelationships,
                    repo,
                    issue,
                    () => checkCancellation(signal),
                )
            ).reason;

        const reconsiderBlockedIssues = (): Promise<void> =>
            reconcileQueued(async () => {
                for (const { issue, blockedReason } of queue.snapshot()
                    .pending) {
                    if (blockedReason === undefined) continue;
                    queue.updateBlock(issue.number, await blockerReason(issue));
                }
            });

        const skipIneligibleIssue = async (
            issue: GitHubIssue,
        ): Promise<void> => {
            const reason =
                (issue.subIssueCount ?? 0) > 0
                    ? "Live reconciliation found that the issue is a tracking issue."
                    : issue.state !== "open"
                      ? "Live reconciliation found that the issue is no longer open."
                      : "Live reconciliation found that the issue no longer has every required label.";
            const outcome = {
                kind: IssueExecutionOutcomeKind.Skipped,
                reason,
            } as const;
            outcomes.push({ issueNumber: issue.number, outcome });
            queue.skip(issue.number);
            await progress.emit({
                stage: "issue-queue",
                status: "skipped",
                message: reason,
                issue: { number: issue.number, title: issue.title },
            });
            inFlight.delete(issue.number);
            await reconsiderBlockedIssues();
            await persistState(RunStateStatus.Active);
        };

        const reconcilePreviousDelivery = async (
            issue: GitHubIssue,
        ): Promise<boolean> => {
            const previous = await runtime.githubPullRequests?.lookupByBranch(
                repo,
                `ralphie/issue-${issue.number}`,
                branch,
            );
            if (previous !== undefined) {
                const issueContext = await prepareIssue(issue);
                await finalizeIssue(
                    issueContext,
                    previousDeliveryOutcome(previous),
                );
                await reconsiderBlockedIssues();
                return true;
            }
            return false;
        };

        const removeFinishedWorktree = async (
            issueNumber: number,
            outcome: IssueExecutionOutcome,
        ): Promise<void> => {
            if (outcome.kind === IssueExecutionOutcomeKind.Deferred) return;
            await gitQueued(() =>
                repository.removeWorktree(
                    prepared.path,
                    layout.issueWorktreePath(issueNumber),
                ),
            );
        };

        /** Requeues a blocked issue; a blocker closed mid-lookup is rechecked. */
        const deferBlockedIssue = async (
            issue: GitHubIssue,
            blockedReason: string,
            epoch: number,
        ): Promise<void> => {
            queue.defer(issue, blockedReason);
            inFlight.delete(issue.number);
            await persistState(RunStateStatus.Active);
            if (completions !== epoch) await reconsiderBlockedIssues();
        };

        /** One issue from refresh to finalization; holds its slot throughout. */
        const processQueuedIssue = async (
            queuedIssue: GitHubIssue,
        ): Promise<void> => {
            inFlight.set(queuedIssue.number, {
                issue: queuedIssue,
                stage: "issue-execution",
            });
            const issue = await githubIssues.refresh(repo, queuedIssue.number);
            inFlight.set(issue.number, { issue, stage: "issue-execution" });
            if (!isQueuedIssueEligible(issue, issueFilters)) {
                await skipIneligibleIssue(issue);
                return;
            }
            if (await reconcilePreviousDelivery(issue)) return;
            const epoch = completions;
            const blockedReason = await blockerReason(issue);
            if (blockedReason !== undefined) {
                await deferBlockedIssue(issue, blockedReason, epoch);
                return;
            }
            await gitQueued(() =>
                repository.createWorktree(
                    prepared.path,
                    layout.issueWorktreePath(issue.number),
                    branch,
                ),
            );
            const issueContext = await prepareIssue(issue);
            const executed = await executeOrInterrupt(issueContext);
            if (executed.kind === IssueExecutionOutcomeKind.Interrupted) {
                // Worktree and in-flight entry stay: the state is resumable.
                recordIssueOutcome(issue.number, executed);
                return;
            }
            const outcome = noChangeMergePolicy(executed, options.merge);
            await finalizeIssue(issueContext, outcome);
            await removeFinishedWorktree(issue.number, outcome);
            completions += 1;
            await reconsiderBlockedIssues();
        };

        let halted: HaltedRun | undefined;

        await triageBeforeQueue();
        await runIssueTasks({
            queue,
            acquireSlot,
            signal,
            waitWhilePaused: () => control.waitWhilePaused(),
            processIssue: processQueuedIssue,
            stopRequested: () =>
                halted !== undefined || control.snapshot().stopRequested,
        });
        // A stop leaves blocked issues pending for a later run instead of skipping them.
        const stopping = control.snapshot().stopRequested;

        if (
            halted === undefined &&
            !stopping &&
            queue.state() === IssueQueueState.DependencyBlocked
        ) {
            await handleDependencyBlockedQueue({
                queue,
                recordIssueOutcome,
                emitBlockedSkip,
                persistState,
            });
        }

        runOutcome = stopping ? { kind: "stopped" } : { kind: "drained" };
        await persistState(RunStateStatus.Complete);
        inFlight.clear();
        const summary = summarize(actualRunId, outcomes);
        throwIfRunFailed(halted, summary);
        // A stopped run keeps its workspace, as an ended one does, for a later resume.
        if (stopping) return summary;
        const startedMessage = `Removing workspace ${workspace}...`;
        await progress.emit({
            stage: "workspace-cleanup",
            status: "started",
            message: startedMessage,
        });
        try {
            await workspaceService.remove(workspace);
        } catch (error) {
            await progress.emit({
                stage: "workspace-cleanup",
                status: "failed",
                message: `${startedMessage.replace(/\.{3}$/, "")} failed: ${errorMessage(error)}`,
            });
            throw error;
        }
        await progress.emit({
            stage: "workspace-cleanup",
            status: "succeeded",
            message: `Workspace removed: ${workspace}.`,
        });
        return summary;
    };

    try {
        const summary = await run();
        await emitRunSucceeded(progress, config, summary);
        return summary;
    } catch (error) {
        if (config.signal?.aborted === true) runOutcome = { kind: "ended" };
        const finalError = await cancellationError(error, config, {
            inFlight,
            persistCancellationState,
        });
        await emitRunFailed(progress, config, finalError);
        throw finalError;
    }
};

export const issueWorkflow: IssueWorkflow = { run: workflow };