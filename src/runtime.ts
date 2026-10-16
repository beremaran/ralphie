import { makeRepositoryApi } from "./server/app/repository-api.ts";
import { makeYamlDocumentStore } from "./config/adapters/yaml-document-store.ts";
import { makeGitHubRepositoryService } from "./github/adapters/repositories.ts";
import { makeGitHubMergeService } from "./github/adapters/auto-merge.ts";
import { makeGitBaseMergeService } from "./git/adapters/base-merge.ts";
import type { GitHubDeliveryLookupService } from "./github/ports.ts";
import { makeGitHubPullRequestService } from "./github/adapters/pull-requests.ts";
import { makeGitDeliveryBranchService } from "./git/adapters/delivery-branch.ts";
import { CommandRunnerLive } from "./process/adapters/command-runner.ts";
import { type CommandRunnerService } from "./process/ports.ts";
import { makeGitIssueCheckpointService } from "./git/adapters/issue-checkpoint.ts";
import {
    type GitDeliveryBranchService,
    type GitIssueCheckpointService,
} from "./git/ports.ts";
import { makeGitIssueOperationsService } from "./git/adapters/issue-operations.ts";
import { type GitIssueOperationsService } from "./git/ports.ts";
import { makeGitIssuePreparationService } from "./issues/app/issue-preparation.ts";
import { type GitIssuePreparationService } from "./issues/ports.ts";
import { makeGitRemoteSafetyService } from "./git/adapters/remote-safety.ts";
import { type GitRemoteSafetyService } from "./git/ports.ts";
import { makeGitRepositoryInvariantService } from "./git/adapters/repository-invariant.ts";
import { type GitRepositoryInvariantService } from "./git/ports.ts";
import { makeGitRepositoryService } from "./git/adapters/repository.ts";
import { type GitRepositoryService } from "./git/ports.ts";
import { makeGitHubConnection } from "./github/adapters/session.ts";
import { type GitHubConnectionService } from "./github/ports.ts";
import { makeGitHubIssueMutationsService } from "./github/adapters/issue-mutations.ts";
import { type GitHubIssueMutationService } from "./github/ports.ts";
import { makeGitHubIssueRelationshipService } from "./github/adapters/issue-relationships.ts";
import { type GitHubIssueRelationshipService } from "./github/ports.ts";
import { makeGitHubIssuesService } from "./github/adapters/issues.ts";
import { type GitHubIssuesService } from "./github/ports.ts";
import { makeGitHubHandOffService } from "./github/adapters/hand-off.ts";
import { makeGitHubTriageService } from "./github/adapters/triage.ts";
import {
    type GitHubHandOffService,
    type GitHubTriageService,
} from "./github/ports.ts";
import { makeTriageService, type TriageService } from "./issues/app/triage.ts";
import {
    makeIssueArtifactStoreService,
    type IssueArtifactStoreService,
} from "./issues/app/artifacts.ts";
import { nodeIssueArtifactFileSystem } from "./issues/adapters/artifact-file-system.ts";
import {
    makeImplementationExecutorService,
    type ImplementationExecutorService,
} from "./issues/app/implementation-executor.ts";
import { makeIssueVerificationService } from "./issues/app/verification.ts";
import {
    makeResolutionVerificationService,
    type ResolutionVerificationService,
} from "./issues/app/resolution-verification.ts";
import {
    makeIssueExecutorService,
    type IssueExecutorService,
} from "./issues/app/issue-routing.ts";
import {
    makeIssueRecoveryService,
    type IssueRecoveryService,
} from "./issues/app/recovery.ts";
import { nodeReviewEvidenceFiles } from "./issues/adapters/review-evidence-file-system.ts";
import { nodeRecoveryFileSystem } from "./issues/adapters/recovery-file-system.ts";

import {
    makeHandOffRouterService,
    type HandOffRouterService,
} from "./issues/app/hand-off.ts";
import { makeClaudeCodeAdapter } from "./harness/adapters/claude-code.ts";
import { makeOpenCodeAdapter } from "./harness/adapters/opencode.ts";
import { makeCodexAdapter } from "./harness/adapters/codex.ts";
import { makeTemporarySchemaFileWriter } from "./harness/adapters/schema-file.ts";
import { makePiCliAdapter } from "./harness/adapters/pi-cli.ts";
import { makeHarnessService } from "./harness/app/harness-service.ts";
import { nodeSkillFileSystem } from "./harness/adapters/skill-file-system.ts";
import { makeSessionPreparation } from "./harness/app/skill-injection.ts";
import type { TriageLabels } from "./issues/domain/triage-roles.ts";
import { guardReadOnlySessions } from "./harness/app/read-only-session-guard.ts";
import { makeGitWorkingTreeService } from "./git/adapters/working-tree.ts";
import { makeGitRepositoryFactsService } from "./git/adapters/repository-facts.ts";
import { provideRepositoryFacts } from "./agent/repository-facts.ts";
import {
    type HarnessAdapter,
    type HarnessService,
    type SessionEventListener,
} from "./harness/ports.ts";
import { type ProgressReporterService } from "./progress/ports.ts";
import { type Clock, type IdGenerator, type RunLayout } from "./run/ports.ts";
import { RunStateStoreLive } from "./run/adapters/state.ts";
import { type RunStateStoreService } from "./run/ports.ts";
import { makeIdGenerator, systemClock } from "./run/adapters/env.ts";
import { WorkspaceLive } from "./workspace/adapters/workspace.ts";
import { type WorkspaceService } from "./workspace/ports.ts";

export type { IssueWorkflowRuntime } from "./workflow/ports.ts";
import { makeIssueSlotPool } from "./workflow/app/issue-slots.ts";
import type { IssueSlotPool } from "./workflow/ports.ts";

/**
 * The one issue slot pool of this process. Every run it assembles shares it,
 * so `maxIssuesInFlight` caps issues across all runs together.
 */
const processIssueSlots: IssueSlotPool = makeIssueSlotPool();

/** Concrete adapter assembly for one run. Only the command wiring consumes this broad shape; the workflow depends on its focused seam. */
export type RalphieRuntime = {
    readonly commandRunner: CommandRunnerService;
    readonly githubConnection: GitHubConnectionService;
    readonly githubIssues: GitHubIssuesService;
    readonly githubIssueMutations: GitHubIssueMutationService;
    readonly githubIssueRelationships: GitHubIssueRelationshipService;
    /** Posts hand-off comments and swaps triage labels. */
    readonly githubHandOff: GitHubHandOffService;
    /** Posts Agent Briefs and already-implemented comments for AFK triage. */
    readonly githubTriage: GitHubTriageService;
    readonly githubPullRequests?: GitHubDeliveryLookupService;
    readonly gitDeliveryBranches?: GitDeliveryBranchService;
    /** The read-only AFK triager. */
    readonly triage: TriageService;
    readonly gitRepository: GitRepositoryService;
    readonly gitRepositoryInvariant: GitRepositoryInvariantService;
    readonly gitIssueCheckpoint: GitIssueCheckpointService;
    readonly gitIssueOperations: GitIssueOperationsService;
    readonly gitIssuePreparation: GitIssuePreparationService;
    readonly gitRemoteSafety: GitRemoteSafetyService;
    readonly issueArtifactStore: IssueArtifactStoreService;
    /** Shared fresh, read-only resolution verifier for issue routes. */
    readonly resolutionVerification: ResolutionVerificationService;
    readonly implementationExecutor: ImplementationExecutorService;
    readonly issueExecutor: IssueExecutorService;
    readonly issueRecovery: IssueRecoveryService;
    readonly handOffRouter: HandOffRouterService;
    /** Runs every agent session through the configured harness CLIs. */
    readonly harness: HarnessService;
    readonly progress: ProgressReporterService;
    readonly runStateStore: RunStateStoreService;
    readonly layout: RunLayout;
    readonly clock: Clock;
    readonly ids: IdGenerator;
    readonly workspace: WorkspaceService;
    /** The process-wide slot pool shared by every run. */
    readonly issueSlots: IssueSlotPool;
};

export type SkillInjectionSettings = {
    /** Directory whose subdirectories are the skills to inject. */
    readonly directory: string;
    readonly labels: TriageLabels;
};

export type RuntimeOverrides = {
    readonly progress: ProgressReporterService;
    readonly layout: RunLayout;
    /** Receives the events of harness sessions; defaults to discarding them. */
    readonly sessionListener?: SessionEventListener;
    /** Skills and label vocabulary injected into every session; omitted means none. */
    readonly skills?: SkillInjectionSettings;
    readonly clock?: Clock;
    readonly ids?: IdGenerator;
    /** Optional deterministic seam for the issue artifact store. */
    readonly commandRunner?: CommandRunnerService;
    readonly runStateStore?: RunStateStoreService;
    readonly workspace?: WorkspaceService;
};

/** Every harness adapter, keyed by the name roles use to select it. */
export const makeHarnessAdapters = (
    commandRunner: CommandRunnerService,
): Record<string, HarnessAdapter> => ({
    claude: makeClaudeCodeAdapter({ runner: commandRunner }),
    opencode: makeOpenCodeAdapter({ runner: commandRunner }),
    codex: makeCodexAdapter({
        runner: commandRunner,
        schemaFiles: makeTemporarySchemaFileWriter(),
    }),
    pi: makePiCliAdapter({ runner: commandRunner }),
});

/** Assemble the small object graph for one run. */
export const makeLiveRuntime = ({
    progress,
    layout,
    sessionListener = () => {},
    skills,
    clock = systemClock,
    ids = makeIdGenerator(),
    commandRunner = CommandRunnerLive,
    runStateStore = RunStateStoreLive,
    workspace = WorkspaceLive,
}: RuntimeOverrides): RalphieRuntime => {
    const githubConnection = makeGitHubConnection(commandRunner);
    const githubIssues = makeGitHubIssuesService(githubConnection.session);
    const githubIssueMutations = makeGitHubIssueMutationsService(
        githubConnection.session,
    );
    const githubIssueRelationships = makeGitHubIssueRelationshipService(
        githubConnection.session,
    );
    const githubHandOff = makeGitHubHandOffService(githubConnection.session);
    const githubTriage = makeGitHubTriageService(githubConnection.session);
    const bareHarness = makeHarnessService({
        adapters: makeHarnessAdapters(commandRunner),
        listener: sessionListener,
        ids,
        ...(skills === undefined
            ? {}
            : {
                  preparation: makeSessionPreparation({
                      fileSystem: nodeSkillFileSystem,
                      skillsDirectory: skills.directory,
                      labels: skills.labels,
                  }),
              }),
    });
    const harness = provideRepositoryFacts(
        guardReadOnlySessions(
            bareHarness,
            makeGitWorkingTreeService(commandRunner).fingerprint,
        ),
        makeGitRepositoryFactsService(commandRunner).read,
    );
    const gitRepository = makeGitRepositoryService(commandRunner);
    const gitRepositoryInvariant =
        makeGitRepositoryInvariantService(commandRunner);
    const gitIssueCheckpoint = makeGitIssueCheckpointService(commandRunner);
    const gitIssueOperations = makeGitIssueOperationsService(commandRunner);
    const gitRemoteSafety = makeGitRemoteSafetyService(commandRunner);
    const issueArtifactStore = makeIssueArtifactStoreService({
        fileSystem: nodeIssueArtifactFileSystem,
        layout,
        ids,
    });
    const actualGitIssuePreparation = makeGitIssuePreparationService(
        gitIssueCheckpoint,
        issueArtifactStore,
    );
    const issueRecovery = makeIssueRecoveryService(
        {
            fileSystem: nodeRecoveryFileSystem,
            layout,
            clock,
            ids,
        },
        gitIssueCheckpoint,
        progress,
        gitRepositoryInvariant,
    );
    const handOffRouter = makeHandOffRouterService(issueRecovery);
    const issueVerification = makeIssueVerificationService(commandRunner);
    const resolutionVerification = makeResolutionVerificationService(progress);
    const githubPullRequests = makeGitHubPullRequestService(
        githubConnection.session,
    );
    const gitDeliveryBranches = makeGitDeliveryBranchService(commandRunner);
    const implementationExecutor = makeImplementationExecutorService(
        actualGitIssuePreparation,
        gitIssueOperations,
        gitRemoteSafety,
        issueRecovery,
        progress,
        issueVerification,
        resolutionVerification,
        handOffRouter,
        nodeReviewEvidenceFiles,
        githubPullRequests,
        gitDeliveryBranches,
        {
            github: makeGitHubMergeService(githubConnection.session),
            baseMerge: makeGitBaseMergeService(commandRunner),
            clock,
        },
        githubPullRequests,
    );
    const triage = makeTriageService({ progress, resolutionVerification });
    const issueExecutor = makeIssueExecutorService(
        issueArtifactStore,
        implementationExecutor,
        progress,
        handOffRouter,
    );
    return {
        commandRunner,
        githubConnection,
        githubIssues,
        githubIssueMutations,
        githubIssueRelationships,
        githubHandOff,
        githubTriage,
        githubPullRequests,
        gitDeliveryBranches,
        triage,
        gitRepository,
        gitRepositoryInvariant,
        gitIssueCheckpoint,
        gitIssueOperations,
        gitIssuePreparation: actualGitIssuePreparation,
        gitRemoteSafety,
        issueArtifactStore,
        resolutionVerification,
        implementationExecutor,
        issueExecutor,
        issueRecovery,
        handOffRouter,
        harness,
        progress,
        runStateStore,
        layout,
        clock,
        ids,
        workspace,
        issueSlots: processIssueSlots,
    };
};
/** Assemble the server's read-only GitHub capabilities and config mutations. */
export const makeRepositoryServerApi = (input: {
    readonly configDirectory: string;
    readonly homeDirectory: string;
    readonly version: string;
    readonly commandRunner?: CommandRunnerService;
    readonly hasUnfinishedRun?: (repository: string) => Promise<boolean>;
}): ((request: Request) => Promise<Response | undefined>) => {
    const connection = makeGitHubConnection(
        input.commandRunner ?? CommandRunnerLive,
    );
    const repositories = makeGitHubRepositoryService(connection.session);
    const issues = makeGitHubIssuesService(connection.session);
    const relationships = makeGitHubIssueRelationshipService(
        connection.session,
    );
    let connecting: Promise<void> | undefined;
    const connect = (): Promise<void> =>
        (connecting ??= connection.connect().catch((error) => {
            connecting = undefined;
            throw error;
        }));
    return makeRepositoryApi({
        ...input,
        store: makeYamlDocumentStore(input.configDirectory),
        repositories: {
            resolve: async (slug) => {
                await connect();
                return repositories.resolve(slug);
            },
        },
        issues: {
            listOpen: async (repository, filters) => {
                await connect();
                return issues.listOpen(repository, filters);
            },
            refresh: async (repository, number) => {
                await connect();
                return issues.refresh(repository, number);
            },
        },
        relationships: {
            listBlockedBy: async (repository, number) => {
                await connect();
                return relationships.listBlockedBy(repository, number);
            },
            listSubIssues: async (repository, number) => {
                await connect();
                return relationships.listSubIssues(repository, number);
            },
        },
    });
};