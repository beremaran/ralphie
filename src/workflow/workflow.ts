import type {
    GitHubDeliveryPullRequest,
    GitHubIssueMutationService,
} from "../github/ports.ts";
import { performGitHubIntent } from "../issues/app/github-intent.ts";
import {
    adoptionVerdict,
    deliveryBranchFor,
} from "../issues/domain/delivery-adoption.ts";
import type { DeliveryAdoption } from "../issues/app/execution-model.ts";
import { HandOffReason } from "../issues/domain/decisions.ts";
import { readNativeBlockers } from "../issues/app/native-dependencies.ts";
import type { AgentSessions } from "../agent/sessions.ts";
import type { RoleAssignments } from "../harness/app/roles.ts";
import type { SessionRequest } from "../harness/ports.ts";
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
    type InFlightIssueRecord,
    type IssueSettingsRecord,
    RUN_STATE_VERSION,
    type RunOutcome,
    type RunSettingsRecord,
    type RunState,
    RunStateStatus,
} from "../run/state.ts";
import type { Clock } from "../run/ports.ts";
import {
    holdSessionsWhilePaused,
    makeRunControl,
} from "../run/app/run-control.ts";
import { RalphieError, errorMessage, throwIfAborted } from "../shared/error.ts";
import type {
    IssueSettings,
    IssueSettingsReading,
    IssueSlotLease,
    IssueWorkflow,
    IssueWorkflowRuntime,
    SchedulingLimits,
    WorkflowOptions,
    WorkflowSummary,
    WorkflowTriageOptions,
} from "./ports.ts";
import { runTriagePhase } from "./triage-phase.ts";
import {
    makeSessionRegistry,
    resumingHarness,
    type SessionRegistry,
} from "./app/resume.ts";
import { makeIssueSlotPool } from "./app/issue-slots.ts";
import { makeStallTracker } from "./app/stall.ts";
import {
    assignmentChanged,
    changedSettingKeys,
    refreshedRequest,
    SETTINGS_POLL_MS,
    settingsFromOptions,
} from "./app/issue-settings.ts";

/** Reads the settings, turning a thrown read into an invalid reading. */
const readSettingsSafely = async (
    read: () => Promise<IssueSettingsReading>,
): Promise<IssueSettingsReading> => {
    try {
        return await read();
    } catch (error) {
        return { valid: false, message: errorMessage(error) };
    }
};

/** A settings record as run state saves it: resolved values, copied. */
const settingsRecordOf = (settings: IssueSettings): IssueSettingsRecord => ({
    ...(settings.merge === undefined ? {} : { merge: settings.merge }),
    roles: { ...settings.roles },
    ...(settings.sessionLimits === undefined
        ? {}
        : { sessionLimits: { ...settings.sessionLimits } }),
    ...(settings.verificationCommands === undefined
        ? {}
        : { verificationCommands: [...settings.verificationCommands] }),
    ...(settings.implementationAttempts === undefined
        ? {}
        : { implementationAttempts: settings.implementationAttempts }),
    ...(settings.reviewRounds === undefined
        ? {}
        : { reviewRounds: settings.reviewRounds }),
    ...(settings.verificationFixes === undefined
        ? {}
        : { verificationFixes: settings.verificationFixes }),
    ...(settings.skillsDirectory === undefined
        ? {}
        : { skillsDirectory: settings.skillsDirectory }),
});

export type { WorkflowOptions, WorkflowSummary } from "./ports.ts";

const unreachableOutcome = (outcome: never): never => {
    throw new RalphieError({
        message: `Unsupported issue execution outcome: ${String(outcome)}.`,
    });
};

/** How an earlier delivery pull request left an issue. */
type DeliveryReconciliation =
    | { readonly kind: "none" }
    | { readonly kind: "settled" }
    | { readonly kind: "adopt"; readonly adoption: DeliveryAdoption };

/** A delivery branch that holds commits Ralphie did not write, with no pull request. */
const unownedBranchOutcome = (branchUrl: string): IssueExecutionOutcome => ({
    kind: IssueExecutionOutcomeKind.HandOff,
    reason: HandOffReason.NeedsHumanJudgment,
    summary:
        "The delivery branch has commits Ralphie did not write and no pull request.",
    evidence: [branchUrl],
    questions: [
        "Inspect the delivery branch, then open the pull request by hand or remove the branch so Ralphie can retry.",
    ],
    route: "hand-off",
});

const adoptionOf = (
    delivery: DeliveryReconciliation,
): DeliveryAdoption | undefined =>
    delivery.kind === "adopt" ? delivery.adoption : undefined;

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
type ActiveIssueStage = InFlightIssueRecord["stage"];

/** Stages after the executor has settled the outcome: resumed from the saved outcome. */
const settledStages: ReadonlySet<ActiveIssueStage> = new Set([
    "issue-closure",
    "hand-off",
]);

/** The run-scoped settings a run saves, so a resume keeps them (ADR-0010). */
const runSettingsRecordOf = (
    config: WorkflowConfiguration,
): RunSettingsRecord => ({
    issueFilters: {
        labels: [...config.issueFilters.labels],
        sort: config.issueFilters.sort,
        order: config.issueFilters.order,
    },
    handOffLabels: {
        "needs-info": config.handOffLabels["needs-info"],
        "ready-for-human": config.handOffLabels["ready-for-human"],
        replaces: [...config.handOffLabels.replaces],
    },
    ...(config.triage === undefined
        ? {}
        : {
              triage: {
                  labels: { ...config.triage.labels },
                  requireLabels: [...config.triage.requireLabels],
              },
          }),
});

/** Issues a resumed run must not queue again: finished, completed or in flight. */
const resumeExclusions = (resume: RunState): ReadonlySet<number> =>
    new Set([
        ...resume.queue.completedIssueNumbers,
        ...resume.outcomes.map(({ issueNumber }) => issueNumber),
        ...(resume.inFlight ?? []).map(({ issueNumber }) => issueNumber),
    ]);

/**
 * One issue the scheduler holds from the moment it leaves the queue until its
 * outcome is final. `base` is the issue base its worktree started from; it is
 * set once the checkout is prepared, and saved so a resume can rebuild it.
 */
type InFlightIssue = {
    issue: GitHubIssue;
    stage: ActiveIssueStage;
    base?: WorkflowCheckout;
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
    /** The issue-scoped settings each started issue ran with, in start order. */
    readonly issueSettings: ReadonlyArray<{
        readonly issueNumber: number;
        readonly settings: IssueSettings;
    }>;
    readonly runSettings: RunSettingsRecord;
    readonly sessions: SessionRegistry;
    /** The HEAD of an issue's worktree now, or undefined when it has none. */
    readonly worktreeHead: (issueNumber: number) => Promise<string | undefined>;
};

/** The save record of one issue in flight, once its base is known. */
const inFlightRecordOf = async (
    input: PersistWorkflowStateInput,
    record: InFlightIssue,
): Promise<InFlightIssueRecord | undefined> => {
    if (record.base === undefined) return undefined;
    const issueNumber = record.issue.number;
    const worktreeHead = await input.worktreeHead(issueNumber);
    const sessions = input.sessions.recordedFor(issueNumber);
    return {
        issueNumber,
        stage: record.stage,
        checkpoint: { branch: record.base.branch, head: record.base.head },
        ...(worktreeHead === undefined ? {} : { worktreeHead }),
        ...(sessions.length === 0 ? {} : { sessions }),
    };
};

/**
 * Every issue in flight is saved as pending exactly once, and its step, base,
 * worktree head and harness sessions are saved with it. Run state is written
 * whole, so each write is one atomic replacement.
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
    const inFlight: InFlightIssueRecord[] = [];
    for (const record of active) {
        const saved = await inFlightRecordOf(input, record);
        if (saved !== undefined) inFlight.push(saved);
    }
    await input.stateStore.save(input.statePath, {
        version: RUN_STATE_VERSION,
        status,
        runId: input.actualRunId,
        repository: input.repository,
        branch: input.branch,
        roles: input.roles,
        issueSettings: input.issueSettings.map(({ issueNumber, settings }) => ({
            issueNumber,
            settings: settingsRecordOf(settings),
        })),
        runSettings: input.runSettings,
        queue: {
            pending,
            completedIssueNumbers: [...snapshot.completedIssueNumbers],
            processedCount,
        },
        outcomes: input.outcomes.map(({ issueNumber, outcome }) => ({
            issueNumber,
            outcome: copyOutcome(outcome),
        })),
        ...(inFlight.length === 0 ? {} : { inFlight }),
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

type WorkflowConfiguration = {
    readonly repo: string;
    readonly requestedBranch?: string;
    readonly issueFilters: IssueFilters;
    readonly roles: RoleAssignments;
    readonly workspace: string;
    readonly signal?: AbortSignal;
    readonly handOffLabels: HandOffLabels;
    readonly triage?: WorkflowTriageOptions;
    readonly actualRunId: string;
    readonly statePath: string;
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

/** The outcome of an issue that End or an interrupt cut; GitHub is left untouched for it. */
const interruptedOutcome = {
    kind: IssueExecutionOutcomeKind.Interrupted,
    reason: "Run ended before the issue finished.",
} as const;

/** The state a run that stopped mid-run is saved with; a failure saves nothing new (ADR-0009). */
const stoppedStatusFor = (ended: boolean): RunStateStatus =>
    ended ? RunStateStatus.Complete : RunStateStatus.Interrupted;

/**
 * The error a run ends with after it stops mid-run. An interrupt keeps every
 * worktree and session for a resume; End and a resume that cannot continue
 * end the run, and the message says which.
 */
const stoppedRunError = (
    error: unknown,
    stop: {
        readonly ended: boolean;
        readonly interrupted: boolean;
        readonly reason: string | undefined;
    },
    repo: string,
): unknown => {
    if (stop.ended) {
        return new RalphieError({
            message: `Run ended${stop.reason === undefined ? "" : `: ${stop.reason}`}.`,
            cause: error,
        });
    }
    if (stop.interrupted) {
        return new RalphieError({
            message: `Run cancelled; its worktrees and sessions are saved. Resume it with: ralphie drain ${repo} --resume`,
            cause: error,
        });
    }
    return error;
};

/** Whether the run ended: End, or a resume refused for a reason. An interrupt does not end it. */
const endedRun = (
    control: { readonly snapshot: () => { readonly phase: string } },
    input: {
        readonly interrupted: boolean;
        readonly endReason: string | undefined;
    },
): boolean =>
    input.endReason !== undefined ||
    (!input.interrupted && control.snapshot().phase === "ended");

/** The outcome an ended run records; a refused resume names its reason. */
const endedOutcomeFor = (reason: string | undefined): RunOutcome =>
    reason === undefined ? { kind: "ended" } : { kind: "ended", reason };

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
    /** Re-reads the issue-scoped settings for the issue about to start; undefined when the run is ending. */
    readonly readStartSettings: () => Promise<IssueSettings | undefined>;
    readonly processIssue: (
        issue: GitHubIssue,
        settings: IssueSettings,
    ) => Promise<void>;
    /** True while an issue is frozen by an environmental fault; nothing new starts. */
    readonly isStalled: () => boolean;
    /** Admission waits here until no issue is frozen. */
    readonly waitWhileStalled: () => Promise<void>;
    /** True once Stop or End is accepted; no further issue starts. */
    readonly stopRequested: () => boolean;
};

/**
 * Starts eligible issues in queue order while slots are free. With nothing
 * eligible it waits for a running issue, since that finish may release blocked
 * dependents. A stalled run starts nothing new: admissions wait for the stall
 * to clear while the other in-flight issues finish. A fault or Stop stops
 * admissions; started issues settle before this returns, and the first fault
 * is rethrown.
 */
const runIssueTasks = async (input: IssueTaskInput): Promise<void> => {
    const tasks = new Set<Promise<void>>();
    let fault: { readonly error: unknown } | undefined;
    const stopped = (): boolean => fault !== undefined || input.stopRequested();

    const startTask = (
        issue: GitHubIssue,
        lease: IssueSlotLease,
        settings: IssueSettings,
    ): void => {
        const task: Promise<void> = input
            .processIssue(issue, settings)
            .catch((error: unknown) => {
                fault ??= { error };
            })
            .finally(() => {
                lease.release();
                tasks.delete(task);
            });
        tasks.add(task);
    };

    /**
     * Starts the next eligible issue on `lease`, after the pause and a settings
     * re-read. Returns false when admissions should stop.
     */
    const startNextIssue = async (lease: IssueSlotLease): Promise<boolean> => {
        await input.waitWhilePaused();
        const settings = stopped()
            ? undefined
            : await input.readStartSettings();
        if (settings === undefined) {
            lease.release();
            return false;
        }
        const next =
            stopped() || input.isStalled() ? undefined : input.queue.next();
        if (next === undefined) {
            lease.release();
            return !stopped();
        }
        startTask(next, lease, settings);
        return true;
    };

    /** Returns false when admissions should stop. */
    const admitNext = async (): Promise<boolean> => {
        checkCancellation(input.signal);
        if (input.isStalled()) {
            await Promise.race([...tasks, input.waitWhileStalled()]);
            return true;
        }
        if (input.queue.state() !== IssueQueueState.Ready) {
            if (tasks.size === 0) return false;
            await Promise.race(tasks);
            return true;
        }
        return await startNextIssue(await input.acquireSlot());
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

/** A failed issue fails the run after its state is saved; a stall never does. */
const throwIfRunFailed = (summary: WorkflowSummary): void => {
    if (summary.counts.failed > 0) {
        throw new RalphieError({
            message: summaryMessage(
                "Run drained with issue failures",
                summary.counts,
            ),
        });
    }
};

/** The run's controls; a resumed run that had begun stopping keeps stopping. */
const runControlFor = (
    runtime: IssueWorkflowRuntime,
    resume: RunState | undefined,
) =>
    runtime.runControl ??
    makeRunControl(
        resume?.stopRequested === true
            ? { phase: "stopping", stopRequested: true }
            : undefined,
    );

/** The options a resumed run keeps from its first start: intake, labels and triage (ADR-0010). */
const resumedOptionsFor = (
    resume: RunState | undefined,
): Partial<WorkflowOptions> => {
    if (resume === undefined) return {};
    const scoped = resume.runSettings;
    return {
        runId: resume.runId,
        ...(scoped === undefined
            ? {}
            : {
                  issueFilters: scoped.issueFilters,
                  handOffLabels: scoped.handOffLabels,
                  triage: scoped.triage as WorkflowTriageOptions | undefined,
              }),
    };
};

/** Every issue start a resumed run saved, in order; the last is what the next start diffs against. */
const savedSettingsLogFor = (
    resume: RunState | undefined,
): Array<{ readonly issueNumber: number; readonly settings: IssueSettings }> =>
    (resume?.issueSettings ?? []).map(({ issueNumber, settings }) => ({
        issueNumber,
        // A saved record holds the same resolved values the run started with.
        settings: settings as IssueSettings,
    }));

/**
 * Seeds the state a resumed run needs before its first save: the in-flight
 * issues (with their base and stage), their harness sessions and the settings
 * each one keeps.
 */
const seedResumedIssues = (
    resume: RunState | undefined,
    seeds: {
        readonly inFlight: Map<number, InFlightIssue>;
        readonly sessions: SessionRegistry;
        readonly cells: Map<number, { current: IssueSettings }>;
        readonly settingsLog: ReadonlyArray<{
            readonly issueNumber: number;
            readonly settings: IssueSettings;
        }>;
    },
): void => {
    for (const entry of seeds.settingsLog) {
        seeds.cells.set(entry.issueNumber, { current: entry.settings });
    }
    for (const record of resume?.inFlight ?? []) {
        seeds.sessions.seed(record.issueNumber, record.sessions ?? []);
        const issue = resume?.queue.pending.find(
            ({ number }) => number === record.issueNumber,
        );
        if (issue !== undefined) {
            seeds.inFlight.set(record.issueNumber, {
                issue,
                stage: record.stage,
                base: record.checkpoint,
            });
        }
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
        issueArtifactStore,
        githubTriage,
        triage: triageService,
        gitRepository: repository,
        gitRepositoryInvariant: invariantService,
        gitIssueCheckpoint: checkpoints,
        issueExecutor: normalIssueExecutor,
        harness,
    } = runtime;
    const resume = options.resume;
    /**
     * Issue closures under a write-ahead intent. A close whose intent was saved
     * and whose issue already reads closed is not sent again on resume.
     */
    const recordedIssueMutations: GitHubIssueMutationService = {
        close: async (repository, issueNumber, reason) =>
            performGitHubIntent({
                artifacts: await issueArtifactStore.forIssue(issueNumber),
                intent: { kind: "issue-close", issueNumber, reason },
                recover: async () => {
                    const issue = await githubIssues.refresh(
                        repository,
                        issueNumber,
                    );
                    return issue.state === "closed"
                        ? { value: issue }
                        : undefined;
                },
                mutate: () =>
                    issueMutations.close(repository, issueNumber, reason),
            }),
    };
    /** Ctrl-C or SIGTERM: the run is interrupted, not ended. */
    let interrupted = false;
    const control = runControlFor(runtime, resume);
    const interrupt = (): void => {
        interrupted = true;
        control.end();
    };
    if (options.signal?.aborted === true) interrupt();
    options.signal?.addEventListener("abort", interrupt, { once: true });
    const runSignal =
        options.signal === undefined
            ? control.signal
            : AbortSignal.any([options.signal, control.signal]);
    const config = makeWorkflowConfiguration(
        {
            ...options,
            ...resumedOptionsFor(resume),
            workspace: layout.runWorkspace,
            signal: runSignal,
        },
        layout.statePath,
    );
    /** Re-read at each issue start; the options alone when the runtime supplies no reader. */
    const readSettings: () => Promise<IssueSettingsReading> =
        runtime.issueSettings ??
        (() =>
            Promise.resolve({
                valid: true as const,
                settings: settingsFromOptions(options),
            }));
    /** The settings each started issue holds, by issue number; a frozen issue's takes the current values. */
    const cells = new Map<number, { current: IssueSettings }>();
    /** Every issue start in order, saved in run state; the last one is what the next start diffs against. */
    const settingsLog = savedSettingsLogFor(resume);
    /** A resumed run diffs its next start against the last start it saved. */
    let previousStart: (typeof settingsLog)[number] | undefined =
        settingsLog.at(-1);
    const stopRequestedOrEnded = (): boolean => {
        const state = control.snapshot();
        return state.stopRequested || state.phase === "ended";
    };
    /**
     * Reads the settings until one reading is valid, holding a `config` stall
     * while they are not. Undefined when Stop or End ends the wait first.
     */
    const awaitValidSettings = async (): Promise<IssueSettings | undefined> => {
        for (;;) {
            if (stopRequestedOrEnded() || runSignal.aborted) return undefined;
            const reading = await readSettingsSafely(readSettings);
            if (reading.valid) {
                await stalls.endSettingsStall();
                return reading.settings;
            }
            await stalls.beginSettingsStall(reading.message);
            try {
                await clock.sleep(SETTINGS_POLL_MS, runSignal);
            } catch {
                return undefined;
            }
        }
    };
    /** Resolves once the settings name another harness, model or effort for the request's role. */
    const awaitAssignmentChange = async (
        request: SessionRequest,
        signal: AbortSignal,
    ): Promise<void> => {
        for (;;) {
            await clock.sleep(SETTINGS_POLL_MS, signal);
            const reading = await readSettingsSafely(readSettings);
            if (
                reading.valid &&
                assignmentChanged(request, reading.settings.roles[request.role])
            ) {
                return;
            }
        }
    };
    /** A frozen step's request, rebuilt from the current settings, which the issue then keeps. */
    const refreshFrozenRequest = async <Request extends SessionRequest>(
        request: Request,
    ): Promise<Request | undefined> => {
        const settings = await awaitValidSettings();
        if (settings === undefined) return undefined;
        const cell = cells.get(request.issue);
        if (cell !== undefined) cell.current = settings;
        return refreshedRequest(request, settings);
    };
    const stalls = makeStallTracker({
        clock,
        control,
        progress,
        // Without a reader the options never change, so nothing is watched.
        ...(runtime.issueSettings === undefined
            ? {}
            : {
                  assignmentChanged: (request, signal) =>
                      awaitAssignmentChange(request, signal),
              }),
        currentRequest: (request) => refreshFrozenRequest(request),
    });
    const sessions = makeSessionRegistry();
    /** Saves the run state when a session's id arrives; set once the state is first written. */
    let saveSessionIds: () => Promise<void> = () => Promise.resolve();
    const agentHarness = stalls.guard(
        holdSessionsWhilePaused(
            resumingHarness({
                harness,
                registry: sessions,
                onRecorded: () => saveSessionIds(),
            }),
            control,
        ),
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
    /** Open drafts this run adopts, by issue; set when the issue is admitted. */
    const adoptions = new Map<number, DeliveryAdoption>();
    const rememberAdoption = (
        issueNumber: number,
        adoption: DeliveryAdoption | undefined,
    ): void => {
        if (adoption === undefined) adoptions.delete(issueNumber);
        else adoptions.set(issueNumber, adoption);
    };
    // Seeded before the first save, so no in-flight issue drops out of the state.
    seedResumedIssues(resume, { inFlight, sessions, cells, settingsLog });
    /** Saves the run's state with the given status; set once the state is first written. */
    let persistStopped: ((status: RunStateStatus) => Promise<void>) | undefined;
    /** Set once the run has ended; saved with every later state write. */
    let runOutcome: RunOutcome | undefined;
    /** Why a resume cannot continue, when it ends the run. */
    let endReason: string | undefined;
    /** True once the run's own final state is saved; later failures leave it. */
    let finished = false;

    const run = async (): Promise<WorkflowSummary> => {
        checkCancellation(signal);
        let checkout: WorkflowCheckout;

        const prepareWorkspaceAndIssues = async () => {
            // A resumed run keeps its workspace: the clone and worktrees it saved.
            if (resume === undefined) {
                await track(
                    progress,
                    "workspace-cleanup",
                    `Removing existing workspace ${workspace}...`,
                    () => workspaceService.remove(workspace),
                    `Existing workspace removed: ${workspace}.`,
                );
            }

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

        /**
         * The run's queue. A resumed run queues only what it has not finished:
         * the live intake minus its outcomes, completions and in-flight issues,
         * which resume separately.
         */
        const makeQueue = (initialIssues: ReadonlyArray<GitHubIssue>) => {
            if (resume === undefined) {
                return createIssueQueue(toQueuedIssues(initialIssues));
            }
            const excluded = resumeExclusions(resume);
            return createIssueQueue(
                toQueuedIssues(
                    initialIssues.filter(({ number }) => !excluded.has(number)),
                ),
                {
                    // In-flight issues were counted when they started; they count again as they resume.
                    processedCount:
                        resume.queue.processedCount +
                        (resume.inFlight?.length ?? 0),
                    completedIssueNumbers: resume.queue.completedIssueNumbers,
                },
            );
        };

        /** Refuses a resume whose branch changed, ending the run with that reason. */
        const checkResumedBranch = (branch: string): void => {
            if (resume === undefined || resume.branch === branch) return;
            endReason = `the branch changed from ${resume.branch} to ${branch}`;
            throw new RalphieError({
                message: `Run ${actualRunId} cannot resume: ${endReason}.`,
            });
        };

        const prepareRunState = async (input: {
            readonly prepared: Awaited<ReturnType<typeof repository.prepare>>;
            readonly branch: string;
            readonly discoveredIssues: ReadonlyArray<GitHubIssue>;
        }) => {
            const { prepared, discoveredIssues } = input;
            checkResumedBranch(prepared.branch);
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
            return { captureCheckout, queue };
        };

        const prepareWorkflow = async () => {
            const preparedInput = await prepareWorkspaceAndIssues();
            const { captureCheckout, queue } =
                await prepareRunState(preparedInput);
            const { prepared, branch } = preparedInput;
            // A resumed run keeps the outcomes it reached; an interrupted issue's
            // outcome is dropped, since that issue runs again.
            const resumedInFlight = new Set(
                (resume?.inFlight ?? []).map(({ issueNumber }) => issueNumber),
            );
            const outcomes: Array<WorkflowOutcomeEntry> = (
                resume?.outcomes ?? []
            )
                .filter(({ issueNumber }) => !resumedInFlight.has(issueNumber))
                .map(({ issueNumber, outcome }) => ({
                    issueNumber,
                    outcome: outcome as IssueExecutionOutcome,
                }));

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
                            issueSettings: settingsLog,
                            runSettings: runSettingsRecordOf(config),
                            sessions,
                            worktreeHead: (issueNumber) =>
                                repository.worktreeHead(
                                    layout.issueWorktreePath(issueNumber),
                                ),
                        },
                        status,
                    ),
                );
            persistStopped = persistState;
            saveSessionIds = () => persistState(RunStateStatus.Active);
            await persistState(RunStateStatus.Active);
            const issueExecutor = normalIssueExecutor;
            return {
                prepared,
                branch,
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
            captureCheckout,
            queue,
            outcomes,
            persistState,
            issueExecutor,
        } = await prepareWorkflow();

        /** Rolls an issue's worktree back to the base it started from. */
        const restoreIssueCheckout = async (issueNumber: number) => {
            const base = inFlight.get(issueNumber)?.base;
            if (base === undefined) return;
            await checkpoints.restore(layout.issueWorktreePath(issueNumber), {
                branch: base.branch,
                sha: base.head,
            });
        };

        const captureHandOffCheckout = async (
            issueContext: WorkflowIssueContext,
        ): Promise<WorkflowCheckout> => {
            void issueContext;
            return await captureCheckout();
        };

        /**
         * End or Stop cuts the sessions. A cut surfaces as a thrown error or as a
         * failure, and those end the issue interrupted, including one frozen by a
         * stall. A result that already settled (completed, awaiting merge, hand-off)
         * is honored, since its mutations may have started.
         */
        const executeOrInterrupt = async (
            issueContext: WorkflowIssueContext,
        ): Promise<IssueExecutionOutcome> => {
            const number = issueContext.issue.number;
            const cutByRun = (): boolean =>
                signal?.aborted === true || stalls.wasCutByStop(number);
            try {
                const executed = await executeIssue(issueContext);
                const cut =
                    executed.kind === IssueExecutionOutcomeKind.Failed ||
                    executed.kind === IssueExecutionOutcomeKind.Deferred;
                return cutByRun() && cut ? interruptedOutcome : executed;
            } catch (error) {
                if (cutByRun()) return interruptedOutcome;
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

        /** Enters an issue in flight; a resumed one keeps the base and stage it saved. */
        const prepareIssue = async (
            issue: GitHubIssue,
            resumed?: InFlightIssueRecord,
        ): Promise<WorkflowIssueContext> => {
            const current = queue.processedCount();
            const total = queueTotalFor(current);
            const issueBaseCheckout = resumed?.checkpoint ?? { ...checkout };
            inFlight.set(issue.number, {
                issue,
                stage: resumed?.stage ?? "issue-execution",
                base: issueBaseCheckout,
            });
            await persistState(RunStateStatus.Active);
            return {
                issue,
                current,
                total,
                issueBaseCheckout,
            };
        };

        /**
         * The issue's execution context. Its issue-scoped fields read the issue's
         * settings cell when they are used, so only a frozen issue that resumes
         * sees new values; a healthy issue keeps the values it started with.
         */
        const executionContextFor = (
            issue: GitHubIssue,
        ): IssueExecutionContext => {
            const cell = cells.get(issue.number) ?? {
                current: settingsFromOptions(options),
            };
            const agentFor = (settings: IssueSettings): AgentSessions => ({
                harness: agentHarness,
                roles: settings.roles,
                ...(settings.sessionLimits === undefined
                    ? {}
                    : { limits: settings.sessionLimits }),
                ...(settings.skillsDirectory === undefined
                    ? {}
                    : { skillsDirectory: settings.skillsDirectory }),
            });
            const adoption = adoptions.get(issue.number);
            return {
                issue,
                ...(adoption === undefined ? {} : { adoption }),
                get merge() {
                    return cell.current.merge ?? "auto";
                },
                repository: repo,
                repositoryPath: layout.issueWorktreePath(issue.number),
                targetBranch: branch,
                workspace,
                runId: actualRunId,
                runLayout: layout,
                get agent() {
                    return agentFor(cell.current);
                },
                get implementationAttempts() {
                    return cell.current.implementationAttempts;
                },
                get reviewRounds() {
                    return cell.current.reviewRounds;
                },
                get verificationFixes() {
                    return cell.current.verificationFixes;
                },
                repositoryInvariant: invariantService,
                get verificationCommands() {
                    return cell.current.verificationCommands;
                },
                signal,
                intakeLabels: issueFilters.labels,
            };
        };

        /** The merge policy an issue runs with: its settings cell, else the run's options. */
        const mergeFor = (issueNumber: number) =>
            cells.get(issueNumber)?.current.merge ?? options.merge;

        /**
         * Records the settings an issue starts with: the saved log, and a
         * progress event naming the keys that changed since the previous start.
         */
        const beginIssueSettings = async (
            issue: GitHubIssue,
            settings: IssueSettings,
        ): Promise<void> => {
            const previous = previousStart;
            const changed =
                previous === undefined
                    ? []
                    : changedSettingKeys(previous.settings, settings);
            cells.set(issue.number, { current: settings });
            settingsLog.push({ issueNumber: issue.number, settings });
            previousStart = { issueNumber: issue.number, settings };
            if (previous !== undefined && changed.length > 0) {
                await progress.emit({
                    stage: "issue-queue",
                    status: "info",
                    message: `Settings for #${issue.number} differ from #${previous.issueNumber}: ${changed.join(", ")}.`,
                    issue: { number: issue.number, title: issue.title },
                    details: {
                        issueNumber: issue.number,
                        previousIssueNumber: previous.issueNumber,
                        changed,
                    },
                });
            }
        };

        /** The context an opt-in triage session runs in, once its settings are read. */
        const startTriageContext = async (
            issue: GitHubIssue,
        ): Promise<IssueExecutionContext | undefined> => {
            const settings = await awaitValidSettings();
            if (settings === undefined) return undefined;
            await beginIssueSettings(issue, settings);
            return executionContextFor(issue);
        };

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
                    recordedIssueMutations.close(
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

        /** Records the hand-off comment and label move as an intent before sending them. */
        const recordHandOffIntent = async <T>(
            issueNumber: number,
            label: string,
            mutate: () => Promise<T>,
        ): Promise<T> =>
            performGitHubIntent({
                artifacts: await issueArtifactStore.forIssue(issueNumber),
                intent: { kind: "hand-off", issueNumber, label },
                mutate,
            });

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
                    recordHandOffIntent(
                        issueNumber,
                        handOffLabels[target],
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
                    ),
                (result) => ({
                    message: `Issue #${issueNumber} handed off to ${target} (${result.comment} comment).`,
                    details: { commentId: result.commentId },
                }),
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
            await restoreIssueCheckout(issueNumber);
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
            if (
                outcome.kind === IssueExecutionOutcomeKind.Failed ||
                outcome.kind === IssueExecutionOutcomeKind.Deferred
            ) {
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
                githubIssueMutations: recordedIssueMutations,
                githubTriage,
                triage: triageService,
                acquireSlot,
                startContext: startTriageContext,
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
            await removeWorktreeIfPresent(issue.number);
            inFlight.delete(issue.number);
            await reconsiderBlockedIssues();
            await persistState(RunStateStatus.Active);
        };

        /** Removes an issue's worktree if one exists, for an issue that leaves the run. */
        const removeWorktreeIfPresent = async (
            issueNumber: number,
        ): Promise<void> => {
            const path = layout.issueWorktreePath(issueNumber);
            if ((await repository.worktreeHead(path)) === undefined) return;
            await gitQueued(() =>
                repository.removeWorktree(prepared.path, path),
            );
        };

        /**
         * An earlier delivery pull request for the issue. A merged, closed or
         * ready one settles the issue without a new implementation. An open
         * draft is adopted when its delivery branch holds only Ralphie's commits
         * (ADR-0009), and handed off, linked, otherwise.
         */
        const reconcilePreviousDelivery = async (
            issue: GitHubIssue,
            resumed: InFlightIssueRecord | undefined,
        ): Promise<DeliveryReconciliation> => {
            const previous = await runtime.githubPullRequests?.lookupByBranch(
                repo,
                deliveryBranchFor(issue.number),
                branch,
            );
            if (previous === undefined)
                return await reconcileBranchWithoutDraft(issue);
            if (previous.state === "open" && previous.draft) {
                const decision = await reconcileOpenDraft(
                    issue,
                    previous,
                    resumed,
                );
                if (decision !== undefined) return decision;
            }
            const issueContext = await prepareIssue(issue);
            const outcome = previousDeliveryOutcome(previous);
            await finalizeIssue(issueContext, outcome);
            await removeWorktreeIfPresent(issue.number);
            await reconsiderBlockedIssues();
            return { kind: "settled" };
        };

        /**
         * A delivery branch on origin with no pull request: a crash landed the
         * push but not the draft. Ralphie-only commits are adopted and the draft
         * opens again; anything else hands the issue off, linking the branch.
         */
        const reconcileBranchWithoutDraft = async (
            issue: GitHubIssue,
        ): Promise<DeliveryReconciliation> => {
            const deliveries = runtime.gitDeliveryBranches;
            if (deliveries === undefined) return { kind: "none" };
            const history = await gitQueued(() =>
                deliveries.inspect(prepared.path, branch, issue.number),
            );
            if (history === undefined) return { kind: "none" };
            if (adoptionVerdict(history.commits).adoptable)
                return {
                    kind: "adopt",
                    adoption: {
                        head: history.head,
                        fixedPoint: history.fixedPoint,
                    },
                };
            const issueContext = await prepareIssue(issue);
            await finalizeIssue(
                issueContext,
                unownedBranchOutcome(
                    `https://github.com/${repo}/tree/${deliveryBranchFor(issue.number)}`,
                ),
            );
            await removeWorktreeIfPresent(issue.number);
            await reconsiderBlockedIssues();
            return { kind: "settled" };
        };

        /**
         * Adopts an open draft, or returns undefined to hand it off. A resumed
         * issue past its executor finishes from its saved outcome instead.
         */
        const reconcileOpenDraft = async (
            issue: GitHubIssue,
            draft: GitHubDeliveryPullRequest,
            resumed: InFlightIssueRecord | undefined,
        ): Promise<DeliveryReconciliation | undefined> => {
            if (resumed !== undefined && settledStages.has(resumed.stage))
                return { kind: "none" };
            const adoption = await adoptDraft(issue, draft);
            return adoption === undefined
                ? undefined
                : { kind: "adopt", adoption };
        };

        /** The draft's delivery branch as origin holds it, when every commit is Ralphie's. */
        const adoptDraft = async (
            issue: GitHubIssue,
            draft: GitHubDeliveryPullRequest,
        ): Promise<DeliveryAdoption | undefined> => {
            const deliveries = runtime.gitDeliveryBranches;
            if (deliveries === undefined) return undefined;
            const history = await gitQueued(() =>
                deliveries.inspect(prepared.path, branch, issue.number),
            );
            if (
                history === undefined ||
                !adoptionVerdict(history.commits).adoptable
            )
                return undefined;
            return {
                pullRequest: {
                    number: draft.number,
                    url: draft.url,
                    nodeId: draft.nodeId,
                },
                head: history.head,
                fixedPoint: history.fixedPoint,
            };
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
        /**
         * Brings a resumed issue's worktree back to the head it saved, or rebuilds
         * it from its base when it is missing or no longer matches. Its step then
         * restarts from the checkpoint.
         */
        const restoreResumedWorktree = async (
            record: InFlightIssueRecord,
        ): Promise<void> => {
            const path = layout.issueWorktreePath(record.issueNumber);
            const head = await repository.worktreeHead(path);
            if (head !== undefined && head === record.worktreeHead) return;
            if (head !== undefined) {
                await repository.removeWorktree(prepared.path, path);
            }
            await repository.createWorktree(
                prepared.path,
                path,
                record.checkpoint.head,
            );
        };

        /**
         * The outcome a resumed issue already reached, for a stage whose work the
         * executor finished: its closure or hand-off is finished from it.
         */
        const savedOutcomeFor = (
            record: InFlightIssueRecord | undefined,
        ): IssueExecutionOutcome | undefined =>
            record !== undefined && settledStages.has(record.stage)
                ? resume?.outcomes.find(
                      ({ issueNumber }) => issueNumber === record.issueNumber,
                  )?.outcome
                : undefined;

        /** Enters an issue in flight and reads it live; a resumed issue keeps its saved entry. */
        const enterIssue = async (
            queuedIssue: GitHubIssue,
            resumed: InFlightIssueRecord | undefined,
        ): Promise<GitHubIssue> => {
            if (resumed === undefined) {
                inFlight.set(queuedIssue.number, {
                    issue: queuedIssue,
                    stage: "issue-execution",
                });
            }
            const issue = await githubIssues.refresh(repo, queuedIssue.number);
            inFlight.set(issue.number, {
                issue,
                stage: resumed?.stage ?? "issue-execution",
                ...(resumed === undefined ? {} : { base: resumed.checkpoint }),
            });
            return issue;
        };

        /** A resumed issue whose outcome is settled reports it; otherwise its step runs. */
        const executeOrSettle = (
            issueContext: WorkflowIssueContext,
            resumed: InFlightIssueRecord | undefined,
        ): Promise<IssueExecutionOutcome> => {
            const settled = savedOutcomeFor(resumed);
            return settled === undefined
                ? executeOrInterrupt(issueContext)
                : Promise.resolve(settled);
        };

        /** A fresh issue gets a new worktree; a resumed one keeps or rebuilds its own. */
        const readyWorktree = async (
            issue: GitHubIssue,
            settings: IssueSettings,
            resumed: InFlightIssueRecord | undefined,
            adoption: DeliveryAdoption | undefined,
        ): Promise<void> => {
            if (adoption === undefined && resumed !== undefined) {
                await gitQueued(() => restoreResumedWorktree(resumed));
                return;
            }
            if (resumed === undefined)
                await beginIssueSettings(issue, settings);
            const path = layout.issueWorktreePath(issue.number);
            await gitQueued(async () => {
                if (
                    adoption !== undefined &&
                    (await repository.worktreeHead(path)) !== undefined
                ) {
                    // An adopted branch replaces whatever the earlier checkout held.
                    await repository.removeWorktree(prepared.path, path);
                }
                await repository.createWorktree(
                    prepared.path,
                    path,
                    adoption?.head ?? branch,
                );
            });
        };

        /**
         * One issue from refresh to finalization; holds its slot throughout. A
         * resumed issue (`resumed`) re-reads everything live, keeps its saved
         * settings and worktree, and continues from its saved stage.
         */
        const processQueuedIssue = async (
            queuedIssue: GitHubIssue,
            settings: IssueSettings,
            resumed?: InFlightIssueRecord,
        ): Promise<void> => {
            const issue = await enterIssue(queuedIssue, resumed);
            if (!isQueuedIssueEligible(issue, issueFilters)) {
                await skipIneligibleIssue(issue);
                return;
            }
            const delivery = await reconcilePreviousDelivery(issue, resumed);
            if (delivery.kind === "settled") return;
            const epoch = completions;
            const blockedReason = await blockerReason(issue);
            if (blockedReason !== undefined) {
                await deferBlockedIssue(issue, blockedReason, epoch);
                return;
            }
            const adoption = adoptionOf(delivery);
            rememberAdoption(issue.number, adoption);
            await readyWorktree(issue, settings, resumed, adoption);
            const issueContext = await prepareIssue(issue, resumed);
            const executed = await executeOrSettle(issueContext, resumed);
            if (executed.kind === IssueExecutionOutcomeKind.Interrupted) {
                // Worktree and in-flight entry stay: the state is resumable.
                recordIssueOutcome(issue.number, executed);
                return;
            }
            const outcome = noChangeMergePolicy(
                executed,
                mergeFor(issue.number),
            );
            await finalizeIssue(issueContext, outcome);
            await removeFinishedWorktree(issue.number, outcome);
            completions += 1;
            await reconsiderBlockedIssues();
        };

        /**
         * Continues every issue the interrupted run had in flight, before the
         * queue admits anything new. Each takes a slot and its saved settings.
         */
        /** Continues one issue the interrupted run had in flight, holding a slot. */
        const resumeIssue = async (
            record: InFlightIssueRecord,
        ): Promise<void> => {
            const lease = await acquireSlot();
            try {
                const queued = inFlight.get(record.issueNumber)?.issue;
                if (queued === undefined) {
                    throw new RalphieError({
                        message: `Saved run ${actualRunId} has no record of issue #${record.issueNumber}.`,
                    });
                }
                await processQueuedIssue(
                    queued,
                    cells.get(record.issueNumber)?.current ??
                        settingsFromOptions(options),
                    record,
                );
            } finally {
                lease.release();
            }
        };

        /**
         * Continues every issue the interrupted run had in flight, before the
         * queue admits anything new. Each takes a slot and its saved settings.
         */
        const resumeInFlightIssues = async (): Promise<void> => {
            if (resume === undefined) return;
            const results = await Promise.allSettled(
                (resume.inFlight ?? []).map(resumeIssue),
            );
            const failed = results.find(
                (result): result is PromiseRejectedResult =>
                    result.status === "rejected",
            );
            if (failed !== undefined) throw failed.reason;
        };

        await resumeInFlightIssues();
        await triageBeforeQueue();
        await runIssueTasks({
            queue,
            acquireSlot,
            signal,
            waitWhilePaused: () => control.waitWhilePaused(),
            readStartSettings: () => awaitValidSettings(),
            processIssue: processQueuedIssue,
            isStalled: () => stalls.isStalled(),
            waitWhileStalled: () => stalls.waitWhileStalled(),
            stopRequested: () => control.snapshot().stopRequested,
        });
        // A stop leaves blocked issues pending for a later run instead of skipping them.
        const stopping = control.snapshot().stopRequested;

        if (!stopping && queue.state() === IssueQueueState.DependencyBlocked) {
            await handleDependencyBlockedQueue({
                queue,
                recordIssueOutcome,
                emitBlockedSkip,
                persistState,
            });
        }

        runOutcome = stopping ? { kind: "stopped" } : { kind: "drained" };
        await persistState(RunStateStatus.Complete);
        finished = true;
        inFlight.clear();
        const summary = summarize(actualRunId, outcomes);
        throwIfRunFailed(summary);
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

    /** Saves a stopped run's state. A refused resume, before the first save, ends the one on disk. */
    const saveStopped = async (status: RunStateStatus): Promise<void> => {
        if (persistStopped !== undefined) {
            await persistStopped(status);
        } else if (resume !== undefined && status === RunStateStatus.Complete) {
            await stateStore.save(statePath, {
                ...resume,
                status,
                ...(runOutcome === undefined ? {} : { runOutcome }),
                updatedAt: clock.now().toISOString(),
            });
        }
    };

    try {
        const summary = await run();
        await emitRunSucceeded(progress, config, summary);
        return summary;
    } catch (error) {
        const ended = endedRun(control, { interrupted, endReason });
        if (ended) runOutcome = endedOutcomeFor(endReason);
        if (!finished) {
            // Saving a stopped run is best effort after an ordinary failure, so it
            // never hides that failure. An interrupt or End must be saved.
            await saveStopped(stoppedStatusFor(ended)).catch((saveError) => {
                if (interrupted || ended) throw saveError;
            });
        }
        const finalError = stoppedRunError(
            error,
            { ended, interrupted, reason: endReason },
            config.repo,
        );
        await emitRunFailed(progress, config, finalError);
        throw finalError;
    }
};

export const issueWorkflow: IssueWorkflow = { run: workflow };