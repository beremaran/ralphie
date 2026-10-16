import type { GitHubDeliveryLookupService } from "../github/ports.ts";
import type { IssueArtifactStoreService } from "../issues/app/artifacts.ts";
import type { GitHubConnectionService } from "../github/ports.ts";
import type { SessionLimits } from "../agent/sessions.ts";
import type { RoleAssignments } from "../harness/app/roles.ts";
import type { HarnessService } from "../harness/ports.ts";
import type { IssueFilters } from "../github/domain.ts";
import type {
    IssueExecutionOutcome,
    IssueExecutionOutcomeKind,
} from "../issues/app/execution-model.ts";
import type { GitHubIssuesService } from "../github/ports.ts";
import type { GitHubIssueMutationService } from "../github/ports.ts";
import type {
    GitHubIssueRelationshipService,
    GitHubHandOffService,
    GitHubTriageService,
} from "../github/ports.ts";
import type { TriageService } from "../issues/app/triage.ts";
import type { TriageStateLabels } from "../issues/domain/triage.ts";
import type { HandOffLabels } from "../issues/domain/hand-off.ts";
import type {
    GitDeliveryBranchService,
    GitIssueCheckpointService,
    GitIssueOperationsService,
    GitRepositoryInvariantService,
    GitRepositoryService,
} from "../git/ports.ts";
import type { ProgressReporterService } from "../progress/ports.ts";
import type {
    Clock,
    IdGenerator,
    RunLayout,
    RunStateStoreService,
} from "../run/ports.ts";
import type { WorkspaceService } from "../workspace/ports.ts";
import type { IssueExecutorService } from "../issues/app/issue-routing.ts";
import type { RunControlService } from "../run/ports.ts";
import type { RunState } from "../run/state.ts";

/**
 * The focused dependency bundle consumed by the issue workflow.
 *
 * Every field is a core-owned port; the composition root supplies concrete
 * adapters. Keeping the bundle in the core prevents the application from
 * depending on the runtime assembly module.
 */
export type IssueWorkflowRuntime = {
    readonly progress: ProgressReporterService;
    readonly runStateStore: RunStateStoreService;
    readonly layout: RunLayout;
    readonly clock: Clock;
    readonly ids: IdGenerator;
    readonly workspace: WorkspaceService;
    readonly githubConnection: GitHubConnectionService;
    readonly githubIssues: GitHubIssuesService;
    readonly githubIssueRelationships: GitHubIssueRelationshipService;
    readonly githubIssueMutations: GitHubIssueMutationService;
    readonly githubHandOff: GitHubHandOffService;
    /** Posts Agent Briefs and already-implemented comments for AFK triage. */
    readonly githubTriage: GitHubTriageService;
    readonly githubPullRequests?: GitHubDeliveryLookupService;
    /** Per-issue artifacts, where GitHub mutations record their write-ahead intents (ADR-0009). */
    readonly issueArtifactStore: IssueArtifactStoreService;
    /** Reads an issue's delivery branch from origin, to adopt an open draft (ADR-0009). */
    readonly gitDeliveryBranches?: GitDeliveryBranchService;
    /** The read-only triager; only used when `WorkflowOptions.triage` is set. */
    readonly triage: TriageService;
    readonly gitRepository: GitRepositoryService;
    readonly gitRepositoryInvariant: GitRepositoryInvariantService;
    readonly gitIssueCheckpoint: GitIssueCheckpointService;
    readonly gitIssueOperations: GitIssueOperationsService;
    readonly issueExecutor: IssueExecutorService;
    readonly harness: HarnessService;
    /**
     * The slot pool every run in the process shares. Absent means a fresh pool
     * for this run, which is how single-run tests behave.
     */
    readonly issueSlots?: IssueSlotPool;
    /**
     * Reads the live `concurrency` and `maxIssuesInFlight` at each scheduling
     * decision. Absent means the workflow options (or serial defaults) apply.
     */
    readonly schedulingLimits?: () => Promise<SchedulingLimits>;
    /**
     * The run's controls, driven by the server or the terminal. Absent means a
     * fresh control for this run; Ctrl-C/SIGTERM on the signal is End.
     */
    readonly runControl?: RunControlService;
    /**
     * Re-reads the issue-scoped settings at each issue start (ADR-0010). An
     * invalid reading stalls the run with a `config` fault until a later read
     * is valid. Absent means the workflow options apply for the whole run.
     */
    readonly issueSettings?: () => Promise<IssueSettingsReading>;
};

/**
 * The issue-scoped settings one issue runs with, fixed when it starts. Every
 * attempt and review round of the issue uses these values, except that a
 * frozen issue takes the current values when it resumes from a stall.
 */
export type IssueSettings = {
    readonly merge?: "auto" | "human";
    readonly roles: RoleAssignments;
    readonly sessionLimits?: SessionLimits;
    readonly verificationCommands?: ReadonlyArray<string>;
    readonly implementationAttempts?: number;
    readonly reviewRounds?: number;
    readonly verificationFixes?: number;
    /** Where the skills injected into this issue's sessions come from. */
    readonly skillsDirectory?: string;
};

/** One re-read of the issue-scoped settings: usable, or why not. */
export type IssueSettingsReading =
    | { readonly valid: true; readonly settings: IssueSettings }
    | { readonly valid: false; readonly message: string };

/** Opt-in AFK triage of issues that are not agent-ready yet. */
export type WorkflowTriageOptions = {
    /** The repository's label for each of the five triage roles. */
    readonly labels: TriageStateLabels;
    /** Only issues carrying every one of these labels are triaged. */
    readonly requireLabels: ReadonlyArray<string>;
};

export type WorkflowOptions = {
    readonly repo: string;
    readonly merge?: "auto" | "human";
    readonly branch?: string;
    readonly issueFilters: IssueFilters;
    /** The harness, model and effort every role runs with. */
    readonly roles: RoleAssignments;
    /** Session timeouts and spend cap; defaults apply when omitted. */
    readonly sessionLimits?: SessionLimits;
    readonly verificationCommands?: ReadonlyArray<string>;
    readonly implementationAttempts?: number;
    /** Review rounds allowed before handing off to a human. */
    readonly reviewRounds?: number;
    /** Verification repair attempts allowed after a failing verify command. */
    readonly verificationFixes?: number;
    readonly workspace: string;
    readonly signal?: AbortSignal;
    readonly runId: string;
    /** The triage state labels hand-offs apply; canonical names by default. */
    readonly handOffLabels?: HandOffLabels;
    /** AFK triage runs before the queue when set; absent means disabled. */
    readonly triage?: WorkflowTriageOptions;
    /**
     * Fallback caps used only when the runtime supplies no live reader:
     * one issue at a time, at most four in flight across runs.
     */
    readonly concurrency?: number;
    readonly maxIssuesInFlight?: number;
    /**
     * An interrupted run to continue, saved by an earlier start. Its id is the
     * run's id, and its queue, outcomes, issue settings and in-flight issues
     * are restored; everything external is re-read.
     */
    readonly resume?: RunState;
};

export type WorkflowSummary = {
    readonly runId: string;
    readonly outcomes: ReadonlyArray<{
        readonly issueNumber: number;
        readonly outcome: IssueExecutionOutcome;
    }>;
    readonly counts: Readonly<Record<IssueExecutionOutcomeKind, number>>;
};

/** Primary (driving) port: run the issue workflow. */
export type IssueWorkflow = {
    readonly run: (
        options: WorkflowOptions,
        runtime: IssueWorkflowRuntime,
    ) => Promise<WorkflowSummary>;
};
/**
 * Live scheduling caps, read at each scheduling decision. `concurrency` caps
 * one run's issues in flight (triage included); `maxIssuesInFlight` caps every
 * run in the process together.
 */
export type SchedulingLimits = {
    readonly concurrency: number;
    readonly maxIssuesInFlight: number;
};

/** A granted slot; `release` is idempotent. */
export type IssueSlotLease = {
    readonly release: () => void;
};

/** One slot pool shared by every run in the process. */
export type IssueSlotPool = {
    readonly acquire: (input: {
        readonly runId: string;
        readonly limits: () => Promise<SchedulingLimits>;
        readonly signal?: AbortSignal;
    }) => Promise<IssueSlotLease>;
};