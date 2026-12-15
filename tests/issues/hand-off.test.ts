import { GitRemoteSafetyError } from "../../src/git/ports.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import {
    sessionFailure,
    type AgentSessions,
} from "../../src/agent/sessions.ts";
import type {
    HarnessOutcome,
    HarnessRole,
    HarnessService,
    SessionRequest,
} from "../../src/harness/ports.ts";
import { sessionsFor } from "../shared/agent-sessions.ts";
import { type GitHubIssue } from "../../src/github/domain.ts";
import { type GitIssueCheckpointService } from "../../src/git/ports.ts";
import { type IssueCheckpoint } from "../../src/git/ports.ts";
import { type GitIssuePreparationService } from "../../src/issues/ports.ts";
import { type GitIssueOperationsService } from "../../src/git/ports.ts";
import { type GitRemoteSafetyService } from "../../src/git/ports.ts";
import {
    type GitRepositoryInvariant,
    type GitRepositoryInvariantService,
} from "../../src/git/ports.ts";
import { type GitDeliveryBranchService } from "../../src/git/ports.ts";
import { makeGitRepositoryInvariantService } from "../../src/git/adapters/repository-invariant.ts";
import { makeGitDeliveryBranchService } from "../../src/git/adapters/delivery-branch.ts";
import { makeGitRepositoryService } from "../../src/git/adapters/repository.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import { requestStructuredOutput } from "../../src/agent/structured-output.ts";
import { type HandOffRequest } from "../../src/agent/task-session.ts";
import {
    IssueArtifactKind,
    issueFreshnessFingerprint,
    makeIssueArtifactStore,
    type IssueArtifactStore,
    type IssueArtifactStoreService,
    type IssueFreshnessFingerprint,
} from "../../src/issues/app/artifacts.ts";
import {
    HandOffDisposition,
    IssueResolutionStatus,
    HandOffReason,
    handOffVerificationSchema,
    type HandOffVerification,
    type IssueResolutionDecision,
} from "../../src/issues/domain/decisions.ts";
import { implementationResultSchema } from "../../src/issues/app/implementation-attempt.ts";
import {
    makeImplementationExecutorService,
    type ImplementationExecutorService,
} from "../../src/issues/app/implementation-executor.ts";
import {
    type IssueExecutionContext,
    IssueExecutionOutcomeKind,
} from "../../src/issues/app/execution-model.ts";
import { makeIssueExecutorService } from "../../src/issues/app/issue-routing.ts";
import {
    makeHandOffRouterService,
    type HandOffRouterService,
} from "../../src/issues/app/hand-off.ts";
import { nodeRecoveryFileSystem } from "../../src/issues/adapters/recovery-file-system.ts";
import {
    makeIssueRecoveryService,
    type IssueRecoveryService,
    type HandOffRecoveryInput,
} from "../../src/issues/app/recovery.ts";
import { makeResolutionVerificationService } from "../../src/issues/app/resolution-verification.ts";
import { REVIEW_ITERATION_LIMIT } from "../../src/issues/domain/stage.ts";
import {
    type IssueVerificationService,
    VerificationCommandError,
} from "../../src/issues/app/verification.ts";
import type {
    ProgressReporterService,
    ProgressUpdate,
} from "../../src/progress/ports.ts";
import { makeTestProgressRecorder } from "../shared/progress-recorder.ts";
import { countingIds, fixedClock, testLayout } from "../shared/test-values.ts";
import { RalphieError } from "../../src/shared/error.ts";

const issue: GitHubIssue = {
    number: 42,
    title: "Test issue",
    url: "https://github.com/owner/repo/issues/42",
    body: "Test body",
    labels: ["bug"],
    state: "open",
    updatedAt: "2026-08-28T00:00:00.000Z",
    comments: [],
    commentCount: 0,
    commentVersion: "2026-08-28T00:00:00.000Z",
};

const CHECKPOINT: IssueCheckpoint = { branch: "develop", sha: "a".repeat(40) };
const INVARIANT: GitRepositoryInvariant = {
    branch: CHECKPOINT.branch,
    head: CHECKPOINT.sha,
};
const TREE_SHA = "0".repeat(40);
const VERIFIER_TITLE = "Verify hand-off request for issue #42";

const currentFingerprint: IssueFreshnessFingerprint = {
    updatedAt: "2026-08-28T00:00:00.000Z",
    commentCount: 0,
    commentVersion: "2026-08-28T00:00:00.000Z",
};
const changedFingerprint: IssueFreshnessFingerprint = {
    updatedAt: "2026-08-29T00:00:00.000Z",
    commentCount: 1,
    commentVersion: "2026-08-29T00:00:00.000Z",
};

const attentionRequest: HandOffRequest = {
    reason: "missing_information",
    message: "The request is blocked on a prerequisite.",
};

const attentionDecision = {
    disposition: HandOffDisposition.HandOff as const,
    reason: HandOffReason.MissingInformation as const,
    summary: "A prerequisite is still open.",
    evidence: ["Issue body links the open prerequisite."],
    questions: ["Complete the prerequisite, then retry."],
};

const confirmedVerifierOutput: HandOffVerification = attentionDecision;

const commitMessage = { subject: "Implement the requested behavior" };
const implementationChanged = {
    status: "done",
    summary: "Implemented the requested behavior.",
    commitMessage,
};
const implementationHandoff = {
    status: "needs_attention",
    summary: "The premise is outdated.",
    needsAttention: {
        reason: "outdated_premise",
        questions: ["Is the old API still wanted?"],
    },
};
const approvedReview = {
    summary: "The candidate commits address the issue.",
    findings: [],
};
const changesRequestedReview = (description: string) => ({
    summary: `Findings remain: ${description}`,
    findings: [
        {
            kind: "violation",
            standard: "AGENTS.md: keep functions small",
            description,
        },
    ],
});
const approvedSpecReview = {
    summary: "The brief is satisfied.",
    findings: [],
};

/** Scripts for the two parallel review sessions of one review round. */
const reviewScripts = (
    standards: FakeScript["result"],
    spec: FakeScript["result"] = { structured: approvedSpecReview },
): FakeScript[] => [
    { titlePrefix: "Review standards for issue #42", result: standards },
    { titlePrefix: "Review spec for issue #42", result: spec },
];

type FakeStructuredResponse = {
    readonly structured?: unknown;
    readonly handOff?: unknown;
    readonly checkoutUnreadable?: unknown;
    readonly error?: boolean;
    /** The failure kind of an `error` response; defaults to "harness". */
    readonly failureKind?: "timeout" | "access";
};

type FakeScript = {
    readonly titlePrefix: string;
    readonly count?: number;
    readonly result:
        | FakeStructuredResponse
        | ((served: number, request: SessionRequest) => FakeStructuredResponse);
};

type RecordedCreate = {
    readonly sessionID: string;
    readonly title?: string;
    readonly role: HarnessRole;
};

type RecordedPrompt = {
    readonly sessionID: string;
    readonly title: string;
};

/**
 * Deterministic harness. Each structured call is one session, so responses are
 * matched by the session title. A script is served up to `count` times in
 * order; the first matching script with remaining budget wins. Scripted
 * values go through the request's result schema like the real service does.
 */
const fakePi = (
    scripts: ReadonlyArray<FakeScript>,
    beforeRun?: (request: SessionRequest) => Promise<void>,
) => {
    const creates: RecordedCreate[] = [];
    const prompts: RecordedPrompt[] = [];
    const fullPrompts: Array<{ title: string; prompt: string }> = [];
    const served = new Map<string, number>();
    const requests: SessionRequest[] = [];
    const nextResponse = (
        title: string,
        request: SessionRequest,
    ): FakeStructuredResponse => {
        const index = scripts.findIndex((script) => {
            const remaining =
                (script.count ?? Number.POSITIVE_INFINITY) -
                (served.get(script.titlePrefix) ?? 0);
            return title.startsWith(script.titlePrefix) && remaining > 0;
        });
        const script = scripts[index];
        if (script === undefined) {
            throw new Error(`Fake agent has no response for ${title}`);
        }
        const servedCount = (served.get(script.titlePrefix) ?? 0) + 1;
        served.set(script.titlePrefix, servedCount);
        return typeof script.result === "function"
            ? script.result(servedCount, request)
            : script.result;
    };
    const run = async (
        request: SessionRequest & { readonly resultSchema?: z.ZodType },
    ): Promise<HarnessOutcome<unknown>> => {
        await beforeRun?.(request);
        await beforeRun?.(request);
        const title = request.title ?? "";
        const sessionID = `session-${creates.length + 1}`;
        creates.push({ sessionID, title, role: request.role });
        requests.push(request);
        const response = nextResponse(title, request);
        prompts.push({ sessionID, title });
        fullPrompts.push({ title, prompt: request.prompt });
        if (response.error === true) {
            return {
                ok: false,
                failure: {
                    kind: response.failureKind ?? "harness",
                    message: `fake prompt failure for ${title}`,
                },
            };
        }
        const parsed = request.resultSchema?.safeParse({
            result: response.structured,
            ...(response.handOff === undefined
                ? {}
                : { handOff: response.handOff }),
            ...(response.checkoutUnreadable === undefined
                ? {}
                : { checkoutUnreadable: response.checkoutUnreadable }),
        });
        if (parsed !== undefined && !parsed.success) {
            return {
                ok: false,
                failure: {
                    kind: "invalid_result",
                    message: z.prettifyError(parsed.error),
                },
            };
        }
        return {
            ok: true,
            harnessSessionID: sessionID,
            text: "",
            value: parsed?.data,
        };
    };
    const client: AgentSessions = sessionsFor({
        run: run as HarnessService["run"],
    });
    return { client, creates, prompts, fullPrompts, requests };
};

const verifierPromptsOf = (prompts: ReadonlyArray<RecordedPrompt>) =>
    prompts.filter(({ title }) => title.startsWith(VERIFIER_TITLE));

const makeContext = (options: {
    readonly agent: AgentSessions;
    readonly invariant: GitRepositoryInvariantService;
    readonly issueOverride?: GitHubIssue;
}): IssueExecutionContext => ({
    issue: options.issueOverride ?? issue,
    repository: "owner/repo",
    repositoryPath: "/work/repository",
    targetBranch: "develop",
    workspace: "/work/workspace",
    runId: "test-run",
    runLayout: testLayout("/work/workspace", "test-run"),
    agent: options.agent,
    repositoryInvariant: options.invariant,
});

const makeInvariant = (
    verifyCalls: Array<{ branch: string; head: string }>,
): GitRepositoryInvariantService => ({
    capture: async () => INVARIANT,
    verify: async (_repositoryPath, expected) => {
        verifyCalls.push(expected);
    },
});

const makeFakeRecovery = (
    options: {
        readonly failHandOff?: boolean | (() => boolean);
        readonly trace?: string[];
    } = {},
): {
    readonly service: IssueRecoveryService;
    readonly recoveryInputs: HandOffRecoveryInput[];
} => {
    const recoveryInputs: HandOffRecoveryInput[] = [];
    return {
        service: {
            handleReviewExhaustion: async () => ({
                diagnosticsPath: "/diag/review-exhaustion",
            }),
            handleHandOff: async (input) => {
                recoveryInputs.push(input);
                options.trace?.push("recovery:hand-off");
                const failing =
                    typeof options.failHandOff === "function"
                        ? options.failHandOff()
                        : options.failHandOff === true;
                if (failing) {
                    throw new RalphieError({
                        message: "hand-off recovery failed",
                    });
                }
                return { diagnosticsPath: "/diag/hand-off" };
            },
        },
        recoveryInputs,
    };
};

const makeRealRouter = (
    _progress: ProgressReporterService,
): {
    readonly router: HandOffRouterService;
    readonly recovery: IssueRecoveryService;
    readonly recoveryInputs: HandOffRecoveryInput[];
} => {
    const { service, recoveryInputs } = makeFakeRecovery();
    return {
        router: makeHandOffRouterService(service),
        recovery: service,
        recoveryInputs,
    };
};

const makeTrackedStore = async (
    fails?: (method: string) => boolean,
): Promise<IssueArtifactStore> => {
    const store = await makeIssueArtifactStore(issue.number);
    const throwIfFailing = (method: string): void => {
        if (fails?.(method) === true) {
            throw new RalphieError({ message: `persist failed for ${method}` });
        }
    };
    return {
        issueNumber: store.issueNumber,
        write: async (kind, value, signal) => {
            throwIfFailing("write");
            await store.write(kind, value, signal);
        },
        read: store.read,
        has: store.has,
        recordResolutionDecision: async (value, signal) => {
            throwIfFailing("recordResolutionDecision");
            await store.recordResolutionDecision(value, signal);
        },
        beginPendingHandOff: async (value, signal) => {
            throwIfFailing("beginPendingHandOff");
            await store.beginPendingHandOff(value, signal);
        },
        recordHandOffDecision: async (value, signal) => {
            throwIfFailing("recordHandOffDecision");
            await store.recordHandOffDecision(value, signal);
        },
        appendReview: async (review, signal) => {
            throwIfFailing("appendReview");
            await store.appendReview(review, signal);
        },
        resetImplementationAttempt: async (signal) => {
            throwIfFailing("resetImplementationAttempt");
            await store.resetImplementationAttempt(signal);
        },
        clearUnresolvedResolutionDecision: async (signal) => {
            throwIfFailing("clearUnresolvedResolutionDecision");
            return store.clearUnresolvedResolutionDecision(signal);
        },
        invalidateStaleIssueDecisions: async (fingerprint, signal) => {
            throwIfFailing("invalidateStaleIssueDecisions");
            return store.invalidateStaleIssueDecisions(fingerprint, signal);
        },
        invalidateStaleHandOffDecision: async (fingerprint, signal) => {
            throwIfFailing("invalidateStaleHandOffDecision");
            return store.invalidateStaleHandOffDecision(fingerprint, signal);
        },
        invalidateHandOffDecision: async (fingerprint, signal) => {
            throwIfFailing("invalidateHandOffDecision");
            return store.invalidateHandOffDecision(fingerprint, signal);
        },
        clearPendingHandOff: async (signal) => {
            throwIfFailing("clearPendingHandOff");
            await store.clearPendingHandOff(signal);
        },
        beginGitHubIntent: async (intent, signal) => {
            await store.beginGitHubIntent(intent, signal);
        },
        clearGitHubIntent: async (signal) => {
            await store.clearGitHubIntent(signal);
        },
    };
};

type ExecutorHarnessOptions = {
    readonly trace?: string[];
    readonly implementation?: ImplementationExecutorService;
    readonly withRouter?: boolean;
    readonly failPersist?: (method: string) => boolean;
};

const makeExecutorHarness = async (options: ExecutorHarnessOptions = {}) => {
    const trace = options.trace ?? [];
    const events: ProgressUpdate[] = [];
    const progress = makeTestProgressRecorder(events);
    const { client, creates, prompts } = fakePi([
        {
            titlePrefix: VERIFIER_TITLE,
            result: { structured: confirmedVerifierOutput },
        },
    ]);
    const store = await makeTrackedStore(options.failPersist);
    const artifactStores: IssueArtifactStoreService = {
        forIssue: async () => store,
    };
    const recoveryTrace: string[] = [];
    const { service: recovery, recoveryInputs } = makeFakeRecovery({
        trace: recoveryTrace,
    });
    const router =
        options.withRouter === false
            ? undefined
            : makeHandOffRouterService(recovery);
    const implementation =
        options.implementation ??
        ({
            execute: async (input) => {
                trace.push(`implementation:${input.context.issue.number}`);
                return {
                    kind: IssueExecutionOutcomeKind.AwaitingMerge,
                    pullRequestUrl: "https://github.com/owner/repo/pull/123",
                    pullRequestNumber: 123,
                    commitSha: "abc123",
                    reviewCount: 1,
                };
            },
        } satisfies ImplementationExecutorService);
    const verifyCalls: Array<{ branch: string; head: string }> = [];
    const context = makeContext({
        agent: client,
        invariant: makeInvariant(verifyCalls),
    });
    const executor = makeIssueExecutorService(
        artifactStores,
        implementation,
        progress,
        router,
    );
    return {
        executor,
        store,
        context,
        creates,
        prompts,
        trace,
        events,
        verifyCalls,
        recoveryInputs,
        recoveryTrace,
    };
};

type ImplementationHarnessOptions = {
    readonly autoMerge?: import("../../src/issues/app/candidate-review.ts").AutoMergeDependencies;
    readonly remoteSafetyFailure?: GitRemoteSafetyError;
    readonly scripts?: ReadonlyArray<FakeScript>;
    readonly withRouter?: boolean;
    readonly recoveryFailure?: boolean;
    readonly budgets?: Pick<
        IssueExecutionContext,
        "reviewRounds" | "verificationFixes" | "implementationAttempts"
    >;
    readonly verification?: IssueVerificationService;
    readonly recovery?: IssueRecoveryService;
    readonly beforeRun?: (request: SessionRequest) => Promise<void>;
    /** Size of the range diff the fake git operations return. */
    readonly rangeDiffLength?: number;
    /** What the delivery branch's pull request reads as, for recovering an intent. */
    readonly deliveryLookup?: import("../../src/github/ports.ts").GitHubDeliveryLookupService;
    /** Whether a review of the round and head already reached GitHub. */
    readonly reviewPosted?: boolean;
    /** Whether the Nth (1-based) `hasStagedChanges` call sees staged changes. */
    readonly hasStaged?: (call: number) => boolean;
    /** The checkout the executor context points at, for real-git services. */
    readonly repositoryPath?: string;
    /** Overrides the fake invariant, e.g. with the real Git-backed service. */
    readonly invariant?: GitRepositoryInvariantService;
    /** Overrides the fake delivery-branch service, e.g. with the real one. */
    readonly deliveryBranches?: GitDeliveryBranchService;
};

const makeImplementationHarness = async (
    options: ImplementationHarnessOptions = {},
) => {
    const events: ProgressUpdate[] = [];
    const progress = makeTestProgressRecorder(events);
    const { client, creates, prompts, fullPrompts, requests } = fakePi(
        options.scripts ?? [],
        options.beforeRun,
    );
    const store = await makeTrackedStore();
    const recoveryTrace: string[] = [];
    const fakeRecovery = makeFakeRecovery({
        failHandOff: options.recoveryFailure,
        trace: recoveryTrace,
    });
    const recovery = options.recovery ?? fakeRecovery.service;
    const { recoveryInputs } = fakeRecovery;
    const router =
        options.withRouter === false
            ? undefined
            : makeHandOffRouterService(recovery);
    const verifyCalls: Array<{ branch: string; head: string }> = [];
    const context = {
        ...makeContext({
            agent: client,
            invariant: options.invariant ?? makeInvariant(verifyCalls),
        }),
        ...options.budgets,
        ...(options.repositoryPath === undefined
            ? {}
            : { repositoryPath: options.repositoryPath }),
    };
    const trace: string[] = [];
    const commitMessages: Array<{ subject: string; body?: string }> = [];
    const candidateSubjects: string[] = [];
    const rangeDiffs: Array<{ base: string; head: string }> = [];
    const pushedShas: string[] = [];
    let stagedChecks = 0;
    const operations: GitIssueOperationsService = {
        stageAll: async () => {
            trace.push("ops:stageAll");
        },
        readStagedBinaryDiff: async () => {
            trace.push("ops:readDiff");
            return "";
        },
        hasStagedChanges: async () => {
            trace.push("ops:hasStaged");
            stagedChecks += 1;
            return options.hasStaged?.(stagedChecks) ?? true;
        },
        commit: async (_path, message) => {
            candidateSubjects.push(message.subject);
            commitMessages.push(message);
            trace.push("ops:commit");
            return { sha: "c".repeat(40), treeSha: "t".repeat(40) };
        },
        commitCandidate: async (_path, message) => {
            trace.push("ops:commitCandidate");
            candidateSubjects.push(message.subject);
            return { sha: "d".repeat(40), treeSha: "t".repeat(40) };
        },
        readRangeDiff: async (_path, base, head) => {
            trace.push("ops:readRangeDiff");
            rangeDiffs.push({ base, head });
            return options.rangeDiffLength === undefined
                ? "diff --git a/x b/x"
                : `diff --git a/x b/x\n${"+".repeat(options.rangeDiffLength)}`;
        },
        squashCandidates: async () => {
            trace.push("ops:squash");
        },
        push: async (_path, _branch, sha) => {
            trace.push("ops:push");
            pushedShas.push(sha);
        },
    };
    const preparation: GitIssuePreparationService = {
        prepare: async () => CHECKPOINT,
    };
    const remoteSafety: GitRemoteSafetyService = {
        verifyDirectPush: async () => {
            trace.push("ops:remoteSafety");
            if (options.remoteSafetyFailure) throw options.remoteSafetyFailure;
            return {
                repository: "owner/repo",
                branch: "develop",
                origin: "origin",
                commitsBehindBase: 0,
                commitsAheadBase: 1,
                pushMode: "non-force",
            };
        },
    };
    const verification: IssueVerificationService = options.verification ?? {
        stagedTreeSha: async () => TREE_SHA,
        verify: async () => ({
            stagedTreeSha: TREE_SHA,
            commands: [
                { command: "test", exitCode: 0, stdout: "", stderr: "" },
            ],
        }),
    };
    const evidence: Array<{
        readonly repositoryPath: string;
        readonly name: string;
        readonly contents: string;
        removed: boolean;
    }> = [];
    const drafts: Parameters<
        import("../../src/github/ports.ts").GitHubPullRequestService["openDraft"]
    >[0][] = [];
    const prReviews: Parameters<
        import("../../src/github/ports.ts").GitHubPullRequestService["review"]
    >[0][] = [];
    const executor = makeImplementationExecutorService(
        preparation,
        operations,
        remoteSafety,
        recovery,
        progress,
        verification,
        makeResolutionVerificationService(progress),
        router,
        {
            publish: async (input) => {
                const entry = { ...input, removed: false };
                evidence.push(entry);
                return {
                    path: `${input.repositoryPath}/.ralphie-review/${input.name}`,
                    remove: async () => {
                        entry.removed = true;
                    },
                };
            },
        },
        {
            openDraft: async (input) => {
                drafts.push(input);
                return {
                    number: 123,
                    url: "https://github.com/owner/repo/pull/123",
                    nodeId: "PR_123",
                };
            },
            review: async (input) => {
                prReviews.push(input);
                trace.push("pr:review");
            },
            ready: async () => {
                trace.push("pr:ready");
            },
            reviewPosted: async () => options.reviewPosted ?? false,
        },
        options.deliveryBranches ?? {
            prepare: async () => CHECKPOINT.branch,
            attach: async () => {
                trace.push("delivery:attach");
            },
            inspect: async () => undefined,
        },
        options.autoMerge,
        options.deliveryLookup,
    );
    return {
        executor,
        drafts,
        prReviews,
        store,
        context,
        creates,
        prompts,
        trace,
        events,
        verifyCalls,
        evidence,
        recoveryInputs,
        recoveryTrace,
        commitMessages,
        candidateSubjects,
        rangeDiffs,
        pushedShas,
        fullPrompts,
        requests,
    };
};

describe("structured-output hand-off side channel", () => {
    test("rejects an invalid side-channel value", async () => {
        const { client } = fakePi([
            {
                titlePrefix: "Check readiness of issue #42",
                result: {
                    structured: {
                        disposition: HandOffDisposition.Actionable,
                    },
                    handOff: { reason: "not-a-reason" },
                },
            },
        ]);
        await expect(
            requestStructuredOutput(client, {
                role: "hand-off-verifier",
                issue: 1,
                directory: "/work/repository",
                title: "Check readiness of issue #42",
                prompt: "ground the fixture issue",
                schema: handOffVerificationSchema,
            }),
        ).rejects.toBeInstanceOf(RalphieError);
    });

    test("rejects structured output that fails the schema", async () => {
        const { client } = fakePi([
            {
                titlePrefix: "Check readiness of issue #42",
                result: { structured: { disposition: "not-a-disposition" } },
            },
        ]);
        await expect(
            requestStructuredOutput(client, {
                role: "hand-off-verifier",
                issue: 1,
                directory: "/work/repository",
                title: "Check readiness of issue #42",
                prompt: "ground the fixture issue",
                schema: handOffVerificationSchema,
            }),
        ).rejects.toBeInstanceOf(RalphieError);
    });
});

describe("hand-off router", () => {
    test("returns undefined without a handoff or request and starts no verifier session", async () => {
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([]);
        const store = await makeTrackedStore();
        const { router } = makeRealRouter(progress);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        await expect(
            router.route({ context, artifacts: store }),
        ).resolves.toBeUndefined();
        expect(verifierPromptsOf(prompts)).toHaveLength(0);
    });

    test.each([
        { disposition: HandOffDisposition.Actionable },
        { disposition: HandOffDisposition.AlreadyResolved },
    ])(
        "clears the handoff and resumes when the verifier returns $disposition",
        async ({ disposition }) => {
            const events: ProgressUpdate[] = [];
            const progress = makeTestProgressRecorder(events);
            const { client, prompts } = fakePi([
                {
                    titlePrefix: VERIFIER_TITLE,
                    result: { structured: { disposition } },
                },
            ]);
            const store = await makeTrackedStore();
            const { router, recoveryInputs } = makeRealRouter(progress);
            const verifyCalls: Array<{ branch: string; head: string }> = [];
            const context = makeContext({
                agent: client,
                invariant: makeInvariant(verifyCalls),
            });
            const outcome = await router.route({
                context,
                artifacts: store,
                request: attentionRequest,
                checkpoint: CHECKPOINT,
            });
            expect(outcome).toBeUndefined();
            expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(false);
            expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(false);
            expect(recoveryInputs).toHaveLength(0);
            expect(verifierPromptsOf(prompts)).toHaveLength(1);
        },
    );

    test("confirms with one fresh read-only verifier session and invokes recovery once", async () => {
        const { client, prompts, creates } = fakePi([
            {
                titlePrefix: VERIFIER_TITLE,
                result: { structured: confirmedVerifierOutput },
            },
        ]);
        const store = await makeTrackedStore();
        const { service: recovery, recoveryInputs } = makeFakeRecovery();
        const router = makeHandOffRouterService(recovery);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const outcome = await router.route({
            context,
            artifacts: store,
            request: attentionRequest,
            checkpoint: CHECKPOINT,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
            reason: HandOffReason.MissingInformation,
            summary: "A prerequisite is still open.",
            evidence: ["Issue body links the open prerequisite."],
            questions: ["Complete the prerequisite, then retry."],
        });
        const verifierPrompts = verifierPromptsOf(prompts);
        expect(verifierPrompts).toHaveLength(1);
        const verifierSession = creates.find(
            (created) => created.sessionID === verifierPrompts[0]?.sessionID,
        );
        expect(verifierSession).toBeDefined();
        expect(verifyCalls).toEqual([INVARIANT]);
        expect(recoveryInputs).toHaveLength(1);
        expect(recoveryInputs[0]).toMatchObject({
            checkpoint: CHECKPOINT,
            fingerprint: currentFingerprint,
            request: attentionRequest,
            decision: attentionDecision,
        });
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(false);
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(true);
    });

    test("resumes a pending handoff with a fresh verifier session", async () => {
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([
            {
                titlePrefix: VERIFIER_TITLE,
                result: { structured: confirmedVerifierOutput },
            },
        ]);
        const store = await makeTrackedStore();
        await store.beginPendingHandOff({
            request: attentionRequest,
            fingerprint: currentFingerprint,
            checkpoint: CHECKPOINT,
        });
        const { router, recoveryInputs } = makeRealRouter(progress);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const outcome = await router.route({ context, artifacts: store });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(prompts)).toHaveLength(1);
        expect(recoveryInputs).toHaveLength(1);
    });

    test("reuses a persisted decision without a fresh verifier session when recovery retries", async () => {
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([]);
        const store = await makeTrackedStore();
        await store.beginPendingHandOff({
            request: attentionRequest,
            fingerprint: currentFingerprint,
            checkpoint: CHECKPOINT,
        });
        await store.recordHandOffDecision({
            decision: attentionDecision,
            fingerprint: currentFingerprint,
        });
        const { router, recoveryInputs } = makeRealRouter(progress);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const outcome = await router.route({ context, artifacts: store });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(prompts)).toHaveLength(0);
        expect(recoveryInputs).toHaveLength(1);
    });

    test("invalidates a stale persisted decision before verification", async () => {
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([
            {
                titlePrefix: VERIFIER_TITLE,
                result: { structured: confirmedVerifierOutput },
            },
        ]);
        const store = await makeTrackedStore();
        await store.recordHandOffDecision({
            decision: attentionDecision,
            fingerprint: changedFingerprint,
        });
        const { router, recoveryInputs } = makeRealRouter(progress);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const outcome = await router.route({
            context,
            artifacts: store,
            request: attentionRequest,
            checkpoint: CHECKPOINT,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(prompts)).toHaveLength(1);
        expect(recoveryInputs).toHaveLength(1);
    });

    test("propagates verifier failures and keeps the handoff pending", async () => {
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([
            { titlePrefix: VERIFIER_TITLE, result: { error: true } },
        ]);
        const store = await makeTrackedStore();
        const { router, recoveryInputs } = makeRealRouter(progress);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        await expect(
            router.route({
                context,
                artifacts: store,
                request: attentionRequest,
                checkpoint: CHECKPOINT,
            }),
        ).rejects.toBeInstanceOf(RalphieError);
        expect(verifierPromptsOf(prompts)).toHaveLength(1);
        expect(recoveryInputs).toHaveLength(0);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(true);
    });
});

describe("issue executor hand-off routing", () => {
    test("executes normally with zero verifier sessions when no signal is present", async () => {
        const harness = await makeExecutorHarness();
        const outcome = await harness.executor.execute(harness.context);
        expect(outcome).toEqual({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            pullRequestUrl: "https://github.com/owner/repo/pull/123",
            pullRequestNumber: 123,
            commitSha: "abc123",
            reviewCount: 1,
        });
        expect(verifierPromptsOf(harness.prompts)).toHaveLength(0);
        expect(harness.trace[0]).toBe("implementation:42");
        expect(harness.trace).toContain("implementation:42");
        expect(harness.recoveryInputs).toHaveLength(0);
    });

    test.each([
        "resolution-verifier",
        "implementer",
        "standards-reviewer",
        "spec-reviewer",
        "fixer",
        "hand-off-verifier",
    ] as const)(
        "a rejected model in the %s stops implementation without recovery hand-off",
        async (role) => {
            const implementation = await makeImplementationHarness({
                hasStaged: () => role !== "resolution-verifier",
                scripts: [
                    {
                        titlePrefix: "Implement issue #42",
                        result:
                            role === "hand-off-verifier"
                                ? {
                                      structured: implementationChanged,
                                      handOff: attentionRequest,
                                  }
                                : { structured: implementationChanged },
                    },
                    ...reviewScripts({
                        structured: changesRequestedReview("Missing behavior"),
                    }),
                ],
                beforeRun: async (request) => {
                    if (request.role === role)
                        throw sessionFailure(role, {
                            kind: "model",
                            message: "Unknown model no-such-model",
                        });
                },
            });
            const harness = await makeExecutorHarness({
                implementation: implementation.executor,
            });
            const outcome = await harness.executor.execute(
                implementation.context,
            );
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.Deferred,
                cause: "model",
            });
            expect(harness.recoveryInputs).toHaveLength(0);
            expect(implementation.recoveryInputs).toHaveLength(0);
            expect(implementation.pushedShas).toHaveLength(
                ["standards-reviewer", "spec-reviewer", "fixer"].includes(role)
                    ? 1
                    : 0,
            );
        },
    );

    const blind = {
        message: "No available tool can read the local checkout.",
    };

    test.each([
        [
            "standards reviewer",
            [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts({
                    structured: approvedReview,
                    handOff: attentionRequest,
                    checkoutUnreadable: blind,
                }),
            ],
        ],
        [
            "hand-off verifier",
            [
                {
                    titlePrefix: "Implement issue #42",
                    result: {
                        structured: implementationChanged,
                        handOff: attentionRequest,
                    },
                },
                {
                    titlePrefix: "Verify hand-off request for issue #42",
                    result: {
                        structured: confirmedVerifierOutput,
                        checkoutUnreadable: blind,
                    },
                },
            ],
        ],
    ] as const)(
        "a %s that cannot read the checkout is deferred instead of handing off",
        async (_name, scripts) => {
            const implementation = await makeImplementationHarness({
                scripts: [...scripts],
            });
            const harness = await makeExecutorHarness({
                implementation: implementation.executor,
            });
            const outcome = await harness.executor.execute(
                implementation.context,
            );
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.Deferred,
                cause: "checkout_unreadable",
            });
            expect(harness.recoveryInputs).toHaveLength(0);
            expect(implementation.recoveryInputs).toHaveLength(0);
            expect(implementation.pushedShas).toHaveLength(
                _name === "standards reviewer" ? 1 : 0,
            );
        },
    );

    test("reuses a recorded hand-off before opening any session", async () => {
        const harness = await makeExecutorHarness();
        await harness.store.write(IssueArtifactKind.HandOffDecision, {
            decision: attentionDecision,
            fingerprint: issueFreshnessFingerprint(harness.context.issue),
        });
        const outcome = await harness.executor.execute(harness.context);
        expect(outcome.kind).toBe(IssueExecutionOutcomeKind.HandOff);
        expect(harness.trace).toEqual([]);
        expect(harness.creates).toHaveLength(0);
    });

    describe("session failures before attempts", () => {
        const implementationFailing = (error: RalphieError) => ({
            execute: async (): Promise<never> => {
                throw error;
            },
        });
        const timeout = sessionFailure("implementer", {
            kind: "timeout",
            message: "took too long",
        });

        test("an implementer session failure becomes a ready-for-human hand-off", async () => {
            const harness = await makeExecutorHarness({
                implementation: implementationFailing(timeout),
            });
            const outcome = await harness.executor.execute(harness.context);
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.HandOff,
                reason: HandOffReason.NeedsHumanJudgment,
                diagnosticsPath: "/diag/hand-off",
            });
            expect(harness.recoveryInputs).toHaveLength(1);
        });

        test("a usage limit defers the issue without handing it off", async () => {
            const harness = await makeExecutorHarness({
                implementation: implementationFailing(
                    sessionFailure("implementer", {
                        kind: "transient",
                        message: "You've hit your session limit",
                        resetHint: "3:10pm",
                    }),
                ),
            });
            const outcome = await harness.executor.execute(harness.context);
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.Deferred,
                cause: "transient",
                resetHint: "3:10pm",
            });
            expect(harness.recoveryInputs).toHaveLength(0);
        });

        test("an unknown model stops the issue without handing it off", async () => {
            const harness = await makeExecutorHarness({
                implementation: implementationFailing(
                    sessionFailure("implementer", {
                        kind: "model",
                        message: "Unknown model no-such-model",
                    }),
                ),
            });
            const outcome = await harness.executor.execute(harness.context);
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.Deferred,
                cause: "model",
            });
            expect(harness.recoveryInputs).toHaveLength(0);
            expect(harness.creates).toHaveLength(0);
            expect(harness.store.has(IssueArtifactKind.HandOffDecision)).toBe(
                false,
            );
        });

        test("expired credentials defer the issue as an auth fault", async () => {
            const harness = await makeExecutorHarness({
                implementation: implementationFailing(
                    sessionFailure("implementer", {
                        kind: "auth",
                        message: "not logged in",
                    }),
                ),
            });
            const outcome = await harness.executor.execute(harness.context);
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.Deferred,
                cause: "auth",
            });
            expect(harness.recoveryInputs).toHaveLength(0);
        });

        test("checkout and GitHub errors keep failing so the next run retries", async () => {
            const harness = await makeExecutorHarness({
                implementation: implementationFailing(
                    new RalphieError({ message: "checkout failed" }),
                ),
            });
            const outcome = await harness.executor.execute(harness.context);
            expect(outcome).toEqual({
                kind: IssueExecutionOutcomeKind.Failed,
                message: "checkout failed",
            });
            expect(harness.recoveryInputs).toHaveLength(0);
        });

        test("a user stop never hands off", async () => {
            const harness = await makeExecutorHarness({
                implementation: implementationFailing(
                    sessionFailure("implementer", {
                        kind: "aborted",
                        message: "stopped",
                    }),
                ),
            });
            const controller = new AbortController();
            controller.abort();
            const stopped = await harness.executor.execute({
                ...harness.context,
                signal: controller.signal,
            });
            expect(stopped.kind).toBe(IssueExecutionOutcomeKind.Failed);
            const cancelled = await harness.executor.execute(harness.context);
            expect(cancelled.kind).toBe(IssueExecutionOutcomeKind.Failed);
            expect(harness.recoveryInputs).toHaveLength(0);
        });
    });

    test("resumes a pending handoff after a verifier failure without trusting the signal", async () => {
        let failVerifier = true;
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([
            {
                titlePrefix: VERIFIER_TITLE,
                count: 1,
                result: () =>
                    failVerifier
                        ? { error: true }
                        : { structured: confirmedVerifierOutput },
            },
            {
                titlePrefix: VERIFIER_TITLE,
                result: { structured: confirmedVerifierOutput },
            },
        ]);
        const store = await makeTrackedStore();
        const { service: recovery, recoveryInputs } = makeFakeRecovery();
        const router = makeHandOffRouterService(recovery);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const executor = makeIssueExecutorService(
            { forIssue: async () => store },
            {
                execute: async ({ context, artifacts }) =>
                    (await router.route({
                        context,
                        artifacts,
                        request: attentionRequest,
                        checkpoint: CHECKPOINT,
                    })) ?? {
                        kind: IssueExecutionOutcomeKind.Failed,
                        message: "Request rejected",
                    },
            },
            progress,
            router,
        );
        const failed = await executor.execute(context);
        expect(failed).toMatchObject({
            kind: IssueExecutionOutcomeKind.Failed,
        });
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(true);
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(false);

        failVerifier = false;
        const resumed = await executor.execute(context);
        expect(resumed).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(prompts)).toHaveLength(2);
        expect(recoveryInputs).toHaveLength(1);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(false);
    });

    test("halts on decision persistence failure and resumes with a fresh verifier", async () => {
        let failPersistence = true;
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([
            {
                titlePrefix: VERIFIER_TITLE,
                result: { structured: confirmedVerifierOutput },
            },
        ]);
        const store = await makeTrackedStore(
            (method) => failPersistence && method === "recordHandOffDecision",
        );
        const { service: recovery, recoveryInputs } = makeFakeRecovery();
        const router = makeHandOffRouterService(recovery);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const executor = makeIssueExecutorService(
            { forIssue: async () => store },
            {
                execute: async ({ context, artifacts }) =>
                    (await router.route({
                        context,
                        artifacts,
                        request: attentionRequest,
                        checkpoint: CHECKPOINT,
                    })) ?? {
                        kind: IssueExecutionOutcomeKind.Failed,
                        message: "Request rejected",
                    },
            },
            progress,
            router,
        );
        const failed = await executor.execute(context);
        expect(failed).toMatchObject({
            kind: IssueExecutionOutcomeKind.Failed,
        });
        expect(recoveryInputs).toHaveLength(0);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(true);
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(false);

        failPersistence = false;
        const resumed = await executor.execute(context);
        expect(resumed).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(prompts)).toHaveLength(2);
        expect(recoveryInputs).toHaveLength(1);
    });

    test("recovery failure after decision persistence reuses the confirmed decision on restart", async () => {
        let failRecovery = true;
        const events: ProgressUpdate[] = [];
        const progress = makeTestProgressRecorder(events);
        const { client, prompts } = fakePi([
            {
                titlePrefix: VERIFIER_TITLE,
                result: { structured: confirmedVerifierOutput },
            },
        ]);
        const store = await makeTrackedStore();
        const { service: recovery, recoveryInputs } = makeFakeRecovery({
            failHandOff: () => failRecovery,
        });
        const router = makeHandOffRouterService(recovery);
        const verifyCalls: Array<{ branch: string; head: string }> = [];
        const context = makeContext({
            agent: client,
            invariant: makeInvariant(verifyCalls),
        });
        const executor = makeIssueExecutorService(
            { forIssue: async () => store },
            {
                execute: async ({ context, artifacts }) =>
                    (await router.route({
                        context,
                        artifacts,
                        request: attentionRequest,
                        checkpoint: CHECKPOINT,
                    })) ?? {
                        kind: IssueExecutionOutcomeKind.Failed,
                        message: "Request rejected",
                    },
            },
            progress,
            router,
        );
        const failed = await executor.execute(context);
        expect(failed).toMatchObject({
            kind: IssueExecutionOutcomeKind.Failed,
            message: "hand-off recovery failed",
        });
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(true);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(true);

        failRecovery = false;
        const resumed = await executor.execute(context);
        expect(resumed).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(prompts)).toHaveLength(1);
        expect(recoveryInputs).toHaveLength(2);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(false);
    });

    test.each(["restore", "verify"])(
        "review recovery %s failure keeps the issue failed",
        async (failure) => {
            const workspace = mkdtempSync(
                join(tmpdir(), "ralphie-review-failure-"),
            );
            try {
                const recovery = makeIssueRecoveryService(
                    {
                        fileSystem: nodeRecoveryFileSystem,
                        layout: testLayout(workspace, "run-1"),
                        clock: fixedClock(),
                        ids: countingIds("recovery"),
                    },
                    {
                        capture: async () => CHECKPOINT,
                        createPatch: async () => "preserved patch",
                        restore: async () => {
                            if (failure === "restore")
                                throw new Error("restore failed");
                        },
                    },
                    makeTestProgressRecorder([]),
                    {
                        capture: async () => INVARIANT,
                        verify: async () => {
                            if (failure === "verify")
                                throw new Error("verify failed");
                        },
                    },
                );
                const implementation = await makeImplementationHarness({
                    budgets: { reviewRounds: 1 },
                    recovery,
                    scripts: [
                        {
                            titlePrefix: "Implement issue #42",
                            result: { structured: implementationChanged },
                        },
                        ...reviewScripts({
                            structured:
                                changesRequestedReview("Missing behavior"),
                        }),
                    ],
                });
                const executor = await makeExecutorHarness({
                    implementation: implementation.executor,
                });
                expect(
                    await executor.executor.execute(implementation.context),
                ).toMatchObject({
                    kind: IssueExecutionOutcomeKind.Failed,
                    message: `${failure} failed`,
                });
                expect(
                    readFileSync(
                        `${testLayout(workspace, "run-1").diagnosticsPath(42, "review-exhaustion")}/changes.patch`,
                        "utf8",
                    ),
                ).toBe("preserved patch");
                expect(executor.trace).not.toContain("decomposition:42");
            } finally {
                rmSync(workspace, { recursive: true, force: true });
            }
        },
    );

    test("review diagnostic failure never publishes a successful hand-off", async () => {
        const recovery = makeFakeRecovery().service;
        const implementation = await makeImplementationHarness({
            budgets: { reviewRounds: 1 },
            recovery: {
                ...recovery,
                handleReviewExhaustion: async () => {
                    throw new RalphieError({
                        message: "Review diagnostics could not be preserved",
                    });
                },
            },
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts({
                    structured: changesRequestedReview("Missing behavior"),
                }),
            ],
        });
        const executor = await makeExecutorHarness({
            implementation: implementation.executor,
        });
        expect(
            await executor.executor.execute(implementation.context),
        ).toMatchObject({
            kind: IssueExecutionOutcomeKind.Failed,
            message: "Review diagnostics could not be preserved",
        });
        expect(implementation.recoveryInputs).toHaveLength(0);
    });

    test("review exhaustion hands off with diagnostics and never decomposes", async () => {
        const implementation = await makeImplementationHarness({
            budgets: { reviewRounds: 1 },
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts({
                    structured: changesRequestedReview(
                        "Fix the missing behavior",
                    ),
                }),
            ],
        });
        const executor = await makeExecutorHarness({
            implementation: implementation.executor,
        });
        const outcome = await executor.executor.execute(implementation.context);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            diagnosticsPath: "/diag/review-exhaustion",
            evidence: expect.arrayContaining([
                expect.stringContaining("/diag/review-exhaustion"),
            ]),
        });
        expect(executor.trace).not.toContain("decomposition:42");
        expect(
            implementation.prompts.some(({ title }) =>
                title.startsWith("Decompose"),
            ),
        ).toBe(false);
    });
});

describe("implementation executor hand-off routing", () => {
    test("completes the full implementation flow with zero verifier sessions when no signal is present", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        expect(verifierPromptsOf(harness.prompts)).toHaveLength(0);
        expect(harness.recoveryInputs).toHaveLength(0);
        expect(harness.trace).toContain("ops:commit");
        expect(harness.trace).toContain("ops:push");
    });

    test.each([
        { disposition: HandOffDisposition.Actionable },
        { disposition: HandOffDisposition.AlreadyResolved },
    ])(
        "resumes the original implementation and review flow when the verifier rejects with $disposition",
        async ({ disposition }) => {
            const harness = await makeImplementationHarness({
                scripts: [
                    {
                        titlePrefix: "Implement issue #42",
                        result: {
                            structured: implementationChanged,
                            handOff: attentionRequest,
                        },
                    },
                    {
                        titlePrefix: VERIFIER_TITLE,
                        result: { structured: { disposition } },
                    },
                    ...reviewScripts({ structured: approvedReview }),
                ],
            });
            const outcome = await harness.executor.execute({
                context: harness.context,
                artifacts: harness.store,
            });
            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.AwaitingMerge,
            });
            expect(verifierPromptsOf(harness.prompts)).toHaveLength(1);
            expect(harness.recoveryInputs).toHaveLength(0);
            expect(harness.trace).toContain("ops:commit");
            expect(harness.trace).toContain("ops:push");
        },
    );

    test("confirms an implementation signal before any stage, commit, or push", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: {
                        structured: implementationChanged,
                        handOff: attentionRequest,
                    },
                },
                {
                    titlePrefix: VERIFIER_TITLE,
                    result: { structured: confirmedVerifierOutput },
                },
            ],
        });
        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(harness.prompts)).toHaveLength(1);
        expect(harness.recoveryInputs).toHaveLength(1);
        expect(harness.recoveryInputs[0]?.checkpoint).toEqual(CHECKPOINT);
        expect(harness.trace).not.toContain("ops:stageAll");
        expect(harness.trace).not.toContain("ops:commit");
        expect(harness.trace).not.toContain("ops:push");
    });

    test("routes a review signal after pushing the verified candidate", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts({
                    structured: approvedReview,
                    handOff: attentionRequest,
                }),
                {
                    titlePrefix: VERIFIER_TITLE,
                    result: { structured: confirmedVerifierOutput },
                },
            ],
        });
        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(verifierPromptsOf(harness.prompts)).toHaveLength(1);
        expect(harness.recoveryInputs).toHaveLength(1);
        expect(harness.prompts).toHaveLength(4);
        expect(harness.trace).toContain("ops:commit");
        expect(harness.trace).toContain("ops:push");
    });

    test("routes a needs_attention implementer result to a hand-off before any stage or commit", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationHandoff },
                },
                {
                    titlePrefix: VERIFIER_TITLE,
                    result: { structured: confirmedVerifierOutput },
                },
            ],
        });
        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: "/diag/hand-off",
        });
        expect(harness.recoveryInputs).toHaveLength(1);
        expect(
            harness.requests.find(({ title }) =>
                title?.startsWith(VERIFIER_TITLE),
            ),
        ).toMatchObject({
            role: "hand-off-verifier",
            issue: 42,
            access: "read-only",
            harness: "claude",
        });
        expect(harness.recoveryInputs[0]?.request?.reason).toBe(
            "outdated_premise",
        );
        expect(harness.trace).not.toContain("ops:stageAll");
        expect(harness.trace).not.toContain("ops:commit");
    });

    test("commits with the implementer's message and runs no commit-message session", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(harness.commitMessages).toEqual([
            { ...commitMessage, body: "Ralphie-Run: test-run" },
        ]);
        expect(
            harness.prompts.some(({ title }) =>
                title.startsWith("Generate commit message"),
            ),
        ).toBe(false);
    });

    test("rejects a done result without a commit message or an over-long subject", () => {
        expect(
            implementationResultSchema.safeParse({
                status: "done",
                summary: "x",
            }).success,
        ).toBe(false);
        expect(
            implementationResultSchema.safeParse({
                status: "done",
                summary: "x",
                commitMessage: { subject: "a".repeat(73) },
            }).success,
        ).toBe(false);
    });

    test("review exhaustion returns a hand-off after the full iteration budget", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                ...reviewScripts((served) => ({
                    structured: changesRequestedReview(`Finding ${served}`),
                })),
                {
                    titlePrefix: "Address review for issue #42",
                    result: {},
                },
            ],
        });
        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(outcome.kind).toBe(IssueExecutionOutcomeKind.HandOff);
        if (outcome.kind === IssueExecutionOutcomeKind.HandOff) {
            expect(outcome.diagnosticsPath).toBe("/diag/review-exhaustion");
        }
        const reviewPrompts = harness.prompts.filter(({ title }) =>
            title.startsWith("Review standards for issue #42"),
        );
        expect(reviewPrompts).toHaveLength(REVIEW_ITERATION_LIMIT);
        expect(verifierPromptsOf(harness.prompts)).toHaveLength(0);
        expect(harness.trace).toContain("ops:commit");
        expect(harness.trace).toContain("ops:push");
    });

    test("review exhaustion follows the configured review rounds", async () => {
        for (const reviewRounds of [2, REVIEW_ITERATION_LIMIT + 1]) {
            const workspace = mkdtempSync(join(tmpdir(), "ralphie-rounds-"));
            try {
                const recoveryTrace: string[] = [];
                let diagnosticPath = "";
                const recovery = makeIssueRecoveryService(
                    {
                        fileSystem: nodeRecoveryFileSystem,
                        layout: testLayout(workspace, "run-1"),
                        clock: fixedClock(),
                        ids: countingIds("recovery"),
                    },
                    {
                        capture: async () => CHECKPOINT,
                        createPatch: async () => {
                            recoveryTrace.push("patch");
                            return "preserved patch";
                        },
                        restore: async () => {
                            const directory = testLayout(
                                workspace,
                                "run-1",
                            ).diagnosticsDirectory(42);
                            diagnosticPath = `${directory}/review-exhaustion`;
                            expect(
                                readFileSync(
                                    `${diagnosticPath}/changes.patch`,
                                    "utf8",
                                ),
                            ).toBe("preserved patch");
                            recoveryTrace.push("restore");
                        },
                    },
                    makeTestProgressRecorder([]),
                    {
                        capture: async () => INVARIANT,
                        verify: async () => {
                            recoveryTrace.push("verify");
                        },
                    },
                );
                const harness = await makeImplementationHarness({
                    budgets: { reviewRounds },
                    recovery,
                    scripts: [
                        {
                            titlePrefix: "Implement issue #42",
                            result: { structured: implementationChanged },
                        },
                        ...reviewScripts((served) => ({
                            structured: changesRequestedReview(
                                `Finding ${served}`,
                            ),
                        })),
                        {
                            titlePrefix: "Address review for issue #42",
                            result: {},
                        },
                    ],
                });

                const outcome = await harness.executor.execute({
                    context: harness.context,
                    artifacts: harness.store,
                });

                expect(outcome.kind).toBe(IssueExecutionOutcomeKind.HandOff);
                expect(recoveryTrace).toEqual(["patch", "restore", "verify"]);
                const metadata = JSON.parse(
                    readFileSync(`${diagnosticPath}/metadata.json`, "utf8"),
                );
                expect(
                    metadata.reviews.map(
                        (review: { attempt: number }) => review.attempt,
                    ),
                ).toEqual(
                    Array.from(
                        { length: reviewRounds },
                        (_, index) => index + 1,
                    ),
                );
                expect(outcome).toMatchObject({
                    diagnosticsPath: diagnosticPath,
                });
                expect(
                    harness.prompts.filter(({ title }) =>
                        title.startsWith("Review standards for issue #42"),
                    ),
                ).toHaveLength(reviewRounds);
            } finally {
                rmSync(workspace, { recursive: true, force: true });
            }
        }
    });

    test("verification repair follows the configured verification fixes", async () => {
        const harness = await makeImplementationHarness({
            budgets: { verificationFixes: 2 },
            verification: {
                stagedTreeSha: async () => TREE_SHA,
                verify: async () => {
                    throw new VerificationCommandError({
                        stagedTreeSha: TREE_SHA,
                        commands: [
                            {
                                command: "bun test",
                                exitCode: 1,
                                stdout: "",
                                stderr: "still red",
                            },
                        ],
                    });
                },
            },
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationChanged },
                },
                {
                    titlePrefix: "Repair verification for issue #42",
                    result: {},
                },
            ],
        });

        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });

        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            summary: expect.stringContaining(
                "Deterministic verification still failed after 2 repair attempts:",
            ),
            diagnosticsPath: "/diag/hand-off",
        });
        expect(
            harness.prompts.filter(({ title }) =>
                title.startsWith("Repair verification for issue #42"),
            ),
        ).toHaveLength(2);
    });

    test("fails closed when an implementation signal arrives without a router", async () => {
        const harness = await makeImplementationHarness({
            withRouter: false,
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: {
                        structured: implementationChanged,
                        handOff: attentionRequest,
                    },
                },
            ],
        });
        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            summary: expect.stringContaining("verifier/router service"),
        });
    });

    test("hands off a failed implementation session instead of requeueing", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { error: true },
                },
            ],
        });

        const outcome = await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });

        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            diagnosticsPath: "/diag/hand-off",
        });
    });
});

describe("hand-off artifacts", () => {
    test("beginPendingHandOff discards a prior decision and records the request", async () => {
        const store = await makeIssueArtifactStore(issue.number);
        await store.recordHandOffDecision({
            decision: attentionDecision,
            fingerprint: currentFingerprint,
        });
        await store.beginPendingHandOff({
            request: attentionRequest,
            fingerprint: currentFingerprint,
            checkpoint: CHECKPOINT,
        });
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(false);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(true);
        const handoff = await store.read(IssueArtifactKind.PendingHandOff);
        expect(handoff.request).toEqual(attentionRequest);
        expect(handoff.checkpoint).toEqual(CHECKPOINT);
        expect(handoff.fingerprint).toEqual(currentFingerprint);
    });

    test("clearPendingHandOff keeps the confirmed decision", async () => {
        const store = await makeIssueArtifactStore(issue.number);
        await store.beginPendingHandOff({
            request: attentionRequest,
            fingerprint: currentFingerprint,
            checkpoint: CHECKPOINT,
        });
        await store.recordHandOffDecision({
            decision: attentionDecision,
            fingerprint: currentFingerprint,
        });
        await store.clearPendingHandOff();
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(true);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(false);
    });

    test("invalidateStaleHandOffDecision drops mismatched state and keeps matching state", async () => {
        const store = await makeIssueArtifactStore(issue.number);
        await store.beginPendingHandOff({
            request: attentionRequest,
            fingerprint: currentFingerprint,
            checkpoint: CHECKPOINT,
        });
        await store.recordHandOffDecision({
            decision: attentionDecision,
            fingerprint: currentFingerprint,
        });
        expect(
            await store.invalidateStaleHandOffDecision(currentFingerprint),
        ).toBe(false);
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(true);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(true);
        expect(
            await store.invalidateStaleHandOffDecision(changedFingerprint),
        ).toBe(true);
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(false);
        expect(store.has(IssueArtifactKind.PendingHandOff)).toBe(false);
    });

    test("invalidateStaleIssueDecisions clears stale decisions across kinds", async () => {
        const store = await makeIssueArtifactStore(issue.number);
        await store.write(IssueArtifactKind.HandOffDecision, {
            decision: attentionDecision,
            fingerprint: changedFingerprint,
        });
        expect(
            await store.invalidateStaleIssueDecisions(currentFingerprint),
        ).toBe(true);
        expect(store.has(IssueArtifactKind.HandOffDecision)).toBe(false);
    });
});

describe("hand-off recovery diagnostics", () => {
    test("reuses a matching diagnostic and restores without creating a new patch", async () => {
        const workspace = mkdtempSync(join(tmpdir(), "ralphie-recovery-"));
        try {
            const trace: string[] = [];
            const events: ProgressUpdate[] = [];
            const progress = makeTestProgressRecorder(events);
            const git: GitIssueCheckpointService = {
                capture: async () => CHECKPOINT,
                createPatch: async () => {
                    trace.push("createPatch");
                    return "--- a/x\n+++ b/x\n";
                },
                restore: async () => {
                    trace.push("restore");
                },
            };
            const verifyCalls: Array<{ branch: string; head: string }> = [];
            const invariant = makeInvariant(verifyCalls);
            const recovery = makeIssueRecoveryService(
                {
                    fileSystem: nodeRecoveryFileSystem,
                    layout: testLayout(workspace, "run-1"),
                    clock: fixedClock(),
                    ids: countingIds("recovery"),
                },
                git,
                progress,
                invariant,
            );
            const input: HandOffRecoveryInput = {
                runId: "run-1",
                repository: "owner/repo",
                workspace,
                repositoryPath: "/work/repository",
                issue,
                checkpoint: CHECKPOINT,
                fingerprint: currentFingerprint,
                decision: attentionDecision,
                request: attentionRequest,
            };
            const first = await recovery.handleHandOff(input);
            const second = await recovery.handleHandOff(input);
            expect(second.diagnosticsPath).toBe(first.diagnosticsPath);
            expect(second.diagnosticsPath).toMatch(/hand-off-/);
            expect(
                trace.filter((entry) => entry === "createPatch"),
            ).toHaveLength(1);
            expect(trace.filter((entry) => entry === "restore")).toHaveLength(
                2,
            );
            expect(verifyCalls).toEqual([INVARIANT, INVARIANT]);
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    test("keys diagnostics by fingerprint so a stale decision cannot reuse them", async () => {
        const workspace = mkdtempSync(join(tmpdir(), "ralphie-recovery-"));
        try {
            const trace: string[] = [];
            const events: ProgressUpdate[] = [];
            const progress = makeTestProgressRecorder(events);
            const git: GitIssueCheckpointService = {
                capture: async () => CHECKPOINT,
                createPatch: async () => {
                    trace.push("createPatch");
                    return "--- a/x\n+++ b/x\n";
                },
                restore: async () => {
                    trace.push("restore");
                },
            };
            const recovery = makeIssueRecoveryService(
                {
                    fileSystem: nodeRecoveryFileSystem,
                    layout: testLayout(workspace, "run-1"),
                    clock: fixedClock(),
                    ids: countingIds("recovery"),
                },
                git,
                progress,
                makeInvariant([]),
            );
            const base = {
                runId: "run-1",
                repository: "owner/repo",
                workspace,
                repositoryPath: "/work/repository",
                issue,
                checkpoint: CHECKPOINT,
                decision: attentionDecision,
                request: attentionRequest,
            };
            const current = await recovery.handleHandOff({
                ...base,
                fingerprint: currentFingerprint,
            });
            const changed = await recovery.handleHandOff({
                ...base,
                fingerprint: changedFingerprint,
            });
            expect(changed.diagnosticsPath).not.toBe(current.diagnosticsPath);
            expect(
                trace.filter((entry) => entry === "createPatch"),
            ).toHaveLength(2);
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    test("reports diagnostic capture failure as recoverable and never restores", async () => {
        const workspace = mkdtempSync(join(tmpdir(), "ralphie-recovery-"));
        try {
            const trace: string[] = [];
            const events: ProgressUpdate[] = [];
            const progress = makeTestProgressRecorder(events);
            const git: GitIssueCheckpointService = {
                capture: async () => CHECKPOINT,
                createPatch: async () => {
                    trace.push("createPatch");
                    throw new Error("git diff failed");
                },
                restore: async () => {
                    trace.push("restore");
                },
            };
            const recovery = makeIssueRecoveryService(
                {
                    fileSystem: nodeRecoveryFileSystem,
                    layout: testLayout(workspace, "run-1"),
                    clock: fixedClock(),
                    ids: countingIds("recovery"),
                },
                git,
                progress,
                makeInvariant([]),
            );
            const input: HandOffRecoveryInput = {
                runId: "run-1",
                repository: "owner/repo",
                workspace,
                repositoryPath: "/work/repository",
                issue,
                checkpoint: CHECKPOINT,
                fingerprint: currentFingerprint,
                decision: attentionDecision,
                request: attentionRequest,
            };
            await expect(recovery.handleHandOff(input)).rejects.toMatchObject({
                name: "RalphieError",
                message: expect.stringContaining(
                    "Failed to capture hand-off diagnostics",
                ),
            });
            expect(trace).not.toContain("restore");
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    test("reports restoration failure as recoverable and emits a failed checkout-restore event", async () => {
        const workspace = mkdtempSync(join(tmpdir(), "ralphie-recovery-"));
        try {
            const trace: string[] = [];
            const events: ProgressUpdate[] = [];
            const progress = makeTestProgressRecorder(events);
            const git: GitIssueCheckpointService = {
                capture: async () => CHECKPOINT,
                createPatch: async () => "--- a/x\n+++ b/x\n",
                restore: async () => {
                    trace.push("restore");
                    throw new Error("git clean failed");
                },
            };
            const verifyCalls: Array<{ branch: string; head: string }> = [];
            const recovery = makeIssueRecoveryService(
                {
                    fileSystem: nodeRecoveryFileSystem,
                    layout: testLayout(workspace, "run-1"),
                    clock: fixedClock(),
                    ids: countingIds("recovery"),
                },
                git,
                progress,
                makeInvariant(verifyCalls),
            );
            const input: HandOffRecoveryInput = {
                runId: "run-1",
                repository: "owner/repo",
                workspace,
                repositoryPath: "/work/repository",
                issue,
                checkpoint: CHECKPOINT,
                fingerprint: currentFingerprint,
                decision: attentionDecision,
                request: attentionRequest,
            };
            await expect(recovery.handleHandOff(input)).rejects.toMatchObject({
                name: "RalphieError",
                message: expect.stringContaining(
                    "Failed to restore the clean checkout",
                ),
            });
            expect(trace).toContain("restore");
            expect(verifyCalls).toEqual([]);
            expect(events).toContainEqual(
                expect.objectContaining({
                    stage: "checkout-restore",
                    status: "failed",
                }),
            );
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    test("reports invariant verification failure as recoverable rather than successful", async () => {
        const workspace = mkdtempSync(join(tmpdir(), "ralphie-recovery-"));
        try {
            const events: ProgressUpdate[] = [];
            const progress = makeTestProgressRecorder(events);
            const git: GitIssueCheckpointService = {
                capture: async () => CHECKPOINT,
                createPatch: async () => "--- a/x\n+++ b/x\n",
                restore: async () => {},
            };
            const invariant: GitRepositoryInvariantService = {
                capture: async () => INVARIANT,
                verify: async () => {
                    throw new RalphieError({
                        message:
                            "Repository branch changed from develop to main.",
                    });
                },
            };
            const recovery = makeIssueRecoveryService(
                {
                    fileSystem: nodeRecoveryFileSystem,
                    layout: testLayout(workspace, "run-1"),
                    clock: fixedClock(),
                    ids: countingIds("recovery"),
                },
                git,
                progress,
                invariant,
            );
            const input: HandOffRecoveryInput = {
                runId: "run-1",
                repository: "owner/repo",
                workspace,
                repositoryPath: "/work/repository",
                issue,
                checkpoint: CHECKPOINT,
                fingerprint: currentFingerprint,
                decision: attentionDecision,
                request: attentionRequest,
            };
            await expect(recovery.handleHandOff(input)).rejects.toMatchObject({
                name: "RalphieError",
                message: expect.stringContaining("branch changed"),
            });
            expect(events).toContainEqual(
                expect.objectContaining({
                    stage: "checkout-restore",
                    status: "failed",
                }),
            );
        } finally {
            rmSync(workspace, { recursive: true, force: true });
        }
    });
});
describe("two-axis review gate", () => {
    const run = async (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
    ) =>
        await harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
    const implement = {
        titlePrefix: "Implement issue #42",
        result: { structured: implementationChanged },
    };
    const smell = {
        kind: "smell",
        standard: "Feature Envy",
        description: "A helper reaches into another module's data.",
    };
    const specFinding = (kind: string) => ({
        kind,
        requirement: "The command prints a summary.",
        description: `Spec finding: ${kind}`,
    });

    test("sends deleted and new-side findings in one combined PR review", async () => {
        const harness = await makeImplementationHarness({
            budgets: { reviewRounds: 1 },
            scripts: [
                implement,
                ...reviewScripts(
                    {
                        structured: {
                            summary: "Keep the old guard.",
                            findings: [
                                {
                                    kind: "violation",
                                    standard: "AGENTS.md: validate",
                                    description: "Restore the guard.",
                                    file: "src/a.ts",
                                    line: 3,
                                    side: "LEFT",
                                },
                            ],
                        },
                    },
                    {
                        structured: {
                            summary: "Fix the replacement.",
                            findings: [
                                {
                                    kind: "wrong",
                                    requirement: "Reject invalid input.",
                                    description: "Validate input.",
                                    file: "src/a.ts",
                                    line: 8,
                                    side: "RIGHT",
                                },
                            ],
                        },
                    },
                ),
            ],
        });
        await run(harness);
        expect(harness.prReviews).toHaveLength(1);
        expect(harness.prReviews[0]?.comments).toEqual([
            {
                path: "src/a.ts",
                line: 3,
                side: "LEFT",
                body: expect.stringContaining("[blocking]"),
            },
            {
                path: "src/a.ts",
                line: 8,
                side: "RIGHT",
                body: expect.stringContaining("[blocking]"),
            },
        ]);
        expect(harness.prReviews[0]?.body).toContain(
            "round 1: changes requested",
        );
        expect(harness.prReviews[0]?.body).toContain(
            "Standards: Keep the old guard. Spec: Fix the replacement.",
        );
    });

    test("runs both reviewers in parallel against the candidate commit", async () => {
        const started = new Set<string>();
        let release: () => void = () => {};
        const bothStarted = new Promise<void>((resolve) => {
            release = resolve;
        });
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
            beforeRun: async (request) => {
                if (
                    request.role !== "standards-reviewer" &&
                    request.role !== "spec-reviewer"
                ) {
                    return;
                }
                started.add(request.role);
                if (started.size === 2) release();
                await bothStarted;
            },
        });
        const outcome = await run(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        expect([...started].sort()).toEqual([
            "spec-reviewer",
            "standards-reviewer",
        ]);
        expect(harness.rangeDiffs).toEqual([
            { base: CHECKPOINT.sha, head: "c".repeat(40) },
        ]);
    });

    test("reviewers get the range, diff and their axis sources in the prompt", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        await run(harness);
        const standards = harness.fullPrompts.find((p: { title: string }) =>
            p.title.startsWith("Review standards"),
        );
        const spec = harness.fullPrompts.find((p: { title: string }) =>
            p.title.startsWith("Review spec"),
        );
        expect(standards?.prompt).toContain(`Fixed point: ${CHECKPOINT.sha}`);
        expect(standards?.prompt).toContain("AGENTS.md");
        expect(standards?.prompt).toContain("<candidate-diff>");
        expect(spec?.prompt).toContain("The issue body is the contract.");
        expect(spec?.prompt).toContain(`Fixed point: ${CHECKPOINT.sha}`);
    });

    test("a diff over the prompt limit is published as a file the reviewers must read, and removed afterwards", async () => {
        const harness = await makeImplementationHarness({
            rangeDiffLength: 150_000,
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        await run(harness);
        expect(harness.evidence).toHaveLength(1);
        const [file] = harness.evidence;
        expect(file?.contents).toContain("Commits, oldest first:");
        expect(file?.contents.length).toBeGreaterThan(150_000);
        expect(file?.removed).toBe(true);
        for (const title of ["Review standards", "Review spec"]) {
            const prompt = harness.fullPrompts.find((p: { title: string }) =>
                p.title.startsWith(title),
            );
            expect(prompt?.prompt).toContain(
                `${file?.repositoryPath}/.ralphie-review/candidate-diff.txt`,
            );
            expect(prompt?.prompt).toContain("Read that whole file");
            expect(prompt?.prompt).toContain("candidate diff truncated");
        }
    });

    test("a small diff stays in the prompt and publishes no file", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        await run(harness);
        expect(harness.evidence).toHaveLength(0);
    });

    test("smells never block", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({
                    structured: {
                        summary: "Smelly but standard.",
                        findings: [smell],
                    },
                }),
            ],
        });
        const outcome = await run(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        expect(harness.candidateSubjects).toHaveLength(1);
    });

    test("a documented-standard violation blocks until fixed", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts((served) => ({
                    structured:
                        served === 1
                            ? changesRequestedReview("Too long")
                            : approvedReview,
                })),
                { titlePrefix: "Address review for issue #42", result: {} },
            ],
        });
        const outcome = await run(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        expect(harness.candidateSubjects).toEqual([
            commitMessage.subject,
            "Address review round 1",
        ]);
    });

    test.each(["missing", "partial", "wrong", "scope_creep"])(
        "a %s spec finding blocks",
        async (kind) => {
            const harness = await makeImplementationHarness({
                budgets: { reviewRounds: 1 },
                scripts: [
                    implement,
                    ...reviewScripts(
                        { structured: approvedReview },
                        {
                            structured: {
                                summary: "Gap.",
                                findings: [specFinding(kind)],
                            },
                        },
                    ),
                ],
            });
            const outcome = await run(harness);
            expect(outcome.kind).toBe(IssueExecutionOutcomeKind.HandOff);
            expect(harness.trace).toContain("ops:commit");
            expect(harness.trace).toContain("ops:push");
        },
    );

    test("auto delivery repairs required checks within the shared review budget and confirms merge", async () => {
        let merged = false;
        let checks = 0;
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
                { titlePrefix: "Fix failing checks", result: {} },
            ],
            autoMerge: {
                github: {
                    read: async () => ({
                        headSha: "c".repeat(40),
                        mergedSha: merged ? "squash-commit" : undefined,
                        contained: merged,
                    }),
                    requiredChecks: async () =>
                        ++checks === 1
                            ? { state: "failed", failures: ["CI: FAILURE"] }
                            : { state: "passed", failures: [] },
                    merge: async () => {
                        merged = true;
                        return "merged";
                    },
                    enableAutoMerge: async () => false,
                },
                baseMerge: { merge: async () => "current" },
                clock: fixedClock(),
            },
        });
        expect(await run(harness)).toMatchObject({
            kind: IssueExecutionOutcomeKind.Completed,
            commitSha: "squash-commit",
            reviewCount: 2,
        });
        expect(
            harness.commitMessages.map((message) => message.subject),
        ).toEqual([commitMessage.subject, "Fix failing checks"]);
        expect(harness.prReviews).toHaveLength(2);
    });

    test("a base conflict is fixed, verified and reviewed before auto merge", async () => {
        let syncs = 0;
        let merged = false;
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
                { titlePrefix: "Resolve base merge conflicts", result: {} },
            ],
            autoMerge: {
                github: {
                    read: async () => ({
                        headSha: "c".repeat(40),
                        mergedSha: merged ? "merge-commit" : undefined,
                        contained: merged,
                    }),
                    requiredChecks: async () => ({
                        state: "passed",
                        failures: [],
                    }),
                    merge: async () => {
                        merged = true;
                        return "merged";
                    },
                    enableAutoMerge: async () => false,
                },
                baseMerge: {
                    merge: async () =>
                        ++syncs === 1 ? "conflicted" : "current",
                },
                clock: fixedClock(),
            },
        });
        expect(await run(harness)).toMatchObject({
            kind: IssueExecutionOutcomeKind.Completed,
            reviewCount: 2,
        });
        expect(harness.commitMessages[1]?.subject).toBe(
            "Resolve base merge conflicts",
        );
        expect(harness.prReviews).toHaveLength(2);
    });

    test("red required checks cannot exceed the review-round budget", async () => {
        const harness = await makeImplementationHarness({
            budgets: { reviewRounds: 1 },
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
            autoMerge: {
                github: {
                    read: async () => ({
                        headSha: "c".repeat(40),
                        mergedSha: undefined,
                        contained: false,
                    }),
                    requiredChecks: async () => ({
                        state: "failed",
                        failures: ["CI failed"],
                    }),
                    merge: async () => {
                        throw new Error("must not merge");
                    },
                    enableAutoMerge: async () => false,
                },
                baseMerge: { merge: async () => "current" },
                clock: fixedClock(),
            },
        });
        expect(await run(harness)).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            evidence: [
                expect.stringContaining(
                    "https://github.com/owner/repo/pull/123",
                ),
            ],
        });
        expect(harness.commitMessages).toHaveLength(1);
    });

    test("pushes every verified round as a separate commit before review", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts((served) => ({
                    structured:
                        served < 3
                            ? changesRequestedReview(`Finding ${served}`)
                            : approvedReview,
                })),
                { titlePrefix: "Address review for issue #42", result: {} },
            ],
        });
        expect(await run(harness)).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            reviewCount: 3,
        });
        expect(
            harness.commitMessages.map((message) => message.subject),
        ).toEqual([
            commitMessage.subject,
            "Address review round 1",
            "Address review round 2",
        ]);
        expect(
            harness.commitMessages.every((message) =>
                message.body?.includes("Ralphie-Run: test-run"),
            ),
        ).toBe(true);
        expect(harness.pushedShas).toHaveLength(3);
        expect(harness.drafts).toHaveLength(1);
        expect(harness.drafts[0]).toMatchObject({
            title: commitMessage.subject,
            base: "develop",
        });
        expect(harness.drafts[0]?.body).toContain("Closes #42");
        expect(harness.drafts[0]?.body).toContain(
            implementationChanged.summary,
        );
        expect(harness.prReviews.map((review) => review.body)).toEqual([
            expect.stringContaining("round 1: changes requested"),
            expect.stringContaining("round 2: changes requested"),
            expect.stringContaining("round 3: approved"),
        ]);
        expect(
            harness.trace.filter((entry) => entry === "pr:review"),
        ).toHaveLength(3);
        expect(harness.trace.at(-1)).toBe("pr:ready");
        expect(harness.trace).not.toContain("ops:squash");
        expect(harness.trace.indexOf("ops:push")).toBeLessThan(
            harness.trace.indexOf("ops:readRangeDiff"),
        );
    });

    test("re-reviews when the final reverification repair changes the approved tree", async () => {
        let verifications = 0;
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
                {
                    titlePrefix: "Repair verification for issue #42",
                    result: {},
                },
            ],
            verification: {
                stagedTreeSha: async () => TREE_SHA,
                verify: async () => {
                    verifications += 1;
                    if (verifications === 2) {
                        throw new VerificationCommandError({
                            stagedTreeSha: TREE_SHA,
                            commands: [
                                {
                                    command: "test",
                                    exitCode: 1,
                                    stdout: "",
                                    stderr: "boom",
                                },
                            ],
                        });
                    }
                    return {
                        stagedTreeSha:
                            verifications < 2 ? TREE_SHA : "9".repeat(40),
                        commands: [
                            {
                                command: "test",
                                exitCode: 0,
                                stdout: "",
                                stderr: "",
                            },
                        ],
                    };
                },
            },
        });
        const outcome = await run(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        expect(
            harness.prompts.filter(({ title }) =>
                title.startsWith("Review standards for issue #42"),
            ),
        ).toHaveLength(2);
        expect(
            harness.trace.filter((entry) => entry === "ops:commit"),
        ).toHaveLength(2);
    });
});
describe("adopted delivery branch (ADR-0009)", () => {
    const adoption = {
        pullRequest: {
            number: 77,
            url: "https://github.com/owner/repo/pull/77",
            nodeId: "PR_77",
        },
        head: "e".repeat(40),
        fixedPoint: "f".repeat(40),
    };
    const runAdopted = async (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
    ) =>
        await harness.executor.execute({
            context: { ...harness.context, adoption },
            artifacts: harness.store,
        });

    /**
     * A real origin whose `ralphie/issue-42` holds the adopted commits, and the
     * issue's worktree detached at the adopted head — exactly what
     * `readyWorktree` leaves behind before an adopted issue executes.
     */
    const makeAdoptedWorktree = async () => {
        const root = mkdtempSync(join(tmpdir(), "ralphie-adopted-"));
        const git = async (path: string, ...args: string[]) => {
            const result = await CommandRunnerLive.run("git", [
                "-C",
                path,
                ...args,
            ]);
            if (result.exitCode !== 0) throw new Error(result.stderr);
            return result.stdout.trim();
        };
        const origin = join(root, "origin.git");
        const seed = join(root, "seed");
        const clone = join(root, "clone");
        const worktreePath = join(root, "worktree");
        await CommandRunnerLive.run("git", ["init", "-q", "--bare", origin]);
        await CommandRunnerLive.run("git", ["init", "-q", "-b", "main", seed]);
        for (const repo of [seed]) {
            await git(repo, "config", "user.email", "t@test.local");
            await git(repo, "config", "user.name", "T");
            await git(repo, "config", "commit.gpgsign", "false");
        }
        writeFileSync(join(seed, "base.txt"), "base\n");
        await git(seed, "add", "base.txt");
        await git(seed, "commit", "-q", "-m", "base commit");
        const fixedPoint = await git(seed, "rev-parse", "HEAD");
        await git(seed, "remote", "add", "origin", origin);
        await git(seed, "push", "-q", "origin", "main");
        await git(seed, "checkout", "-q", "-b", "ralphie/issue-42");
        writeFileSync(join(seed, "adopted.txt"), "adopted\n");
        await git(seed, "add", "adopted.txt");
        await git(
            seed,
            "commit",
            "-q",
            "-m",
            "Implement the issue\n\nRalphie-Run: earlier-run",
        );
        const head = await git(seed, "rev-parse", "HEAD");
        await git(seed, "push", "-q", "origin", "ralphie/issue-42");
        await CommandRunnerLive.run("git", ["clone", "-q", origin, clone]);
        await makeGitRepositoryService(CommandRunnerLive).createWorktree(
            clone,
            worktreePath,
            head,
        );
        return {
            worktreePath,
            adoption: {
                pullRequest: {
                    number: 77,
                    url: "https://github.com/owner/repo/pull/77",
                    nodeId: "PR_77",
                },
                head,
                fixedPoint,
            },
            cleanup: async () => rmSync(root, { recursive: true, force: true }),
        };
    };

    test("reviews the adopted head with fresh budgets and readies the existing draft", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: reviewScripts({ structured: approvedReview }),
        });

        const outcome = await runAdopted(harness);

        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            pullRequestNumber: 77,
            commitSha: adoption.head,
        });
        expect(harness.drafts).toHaveLength(0);
        expect(harness.trace).not.toContain("ops:commit");
        expect(harness.trace).toContain("pr:ready");
        expect(harness.rangeDiffs[0]).toEqual({
            base: adoption.fixedPoint,
            head: adoption.head,
        });
        expect(harness.prReviews[0]).toMatchObject({
            pullRequest: adoption.pullRequest,
            commitSha: adoption.head,
        });
        expect(
            harness.creates.some(({ title }) =>
                title?.startsWith("Implement issue"),
            ),
        ).toBe(false);
    });

    test("an adopted worktree passes the repository invariant for its delivery branch", async () => {
        const fixture = await makeAdoptedWorktree();
        try {
            const harness = await makeImplementationHarness({
                hasStaged: () => false,
                scripts: reviewScripts({ structured: approvedReview }),
                repositoryPath: fixture.worktreePath,
                invariant: makeGitRepositoryInvariantService(CommandRunnerLive),
                deliveryBranches:
                    makeGitDeliveryBranchService(CommandRunnerLive),
            });

            const outcome = await harness.executor.execute({
                context: { ...harness.context, adoption: fixture.adoption },
                artifacts: harness.store,
            });

            expect(outcome).toMatchObject({
                kind: IssueExecutionOutcomeKind.AwaitingMerge,
                pullRequestNumber: 77,
                commitSha: fixture.adoption.head,
            });
        } finally {
            await fixture.cleanup();
        }
    });
});

describe("write-ahead intents in the review gate (ADR-0009)", () => {
    const adoptedHead = "e".repeat(40);
    const adoption = {
        head: adoptedHead,
        fixedPoint: "f".repeat(40),
    };
    const draftPullRequest = {
        number: 77,
        url: "https://github.com/owner/repo/pull/77",
        nodeId: "PR_77",
        state: "open" as const,
        draft: true,
        headSha: adoptedHead,
    };
    const implementAndApprove = [
        {
            titlePrefix: "Implement issue #42",
            result: { structured: implementationChanged },
        },
        ...reviewScripts({ structured: approvedReview }),
    ];
    const runWith = async (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
        withAdoption?: typeof adoption,
    ) =>
        await harness.executor.execute({
            context:
                withAdoption === undefined
                    ? harness.context
                    : { ...harness.context, adoption: withAdoption },
            artifacts: harness.store,
        });

    test("an adopted branch with no draft opens one draft against the base, then reviews it", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: reviewScripts({ structured: approvedReview }),
        });

        const outcome = await runWith(harness, adoption);

        expect(harness.drafts).toEqual([
            expect.objectContaining({
                branch: "ralphie/issue-42",
                base: "develop",
            }),
        ]);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            pullRequestNumber: 123,
        });
        expect(harness.store.has(IssueArtifactKind.GitHubIntent)).toBe(false);
    });

    test("a draft that landed before a crash is recovered, not opened again", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: reviewScripts({ structured: approvedReview }),
            deliveryLookup: {
                lookupByBranch: async () => draftPullRequest,
            },
        });
        await harness.store.beginGitHubIntent({
            kind: "pr-open",
            branch: "ralphie/issue-42",
        });

        const outcome = await runWith(harness, adoption);

        expect(harness.drafts).toHaveLength(0);
        expect(outcome).toMatchObject({ pullRequestNumber: 77 });
    });

    const withDraft = {
        ...adoption,
        pullRequest: {
            number: 123,
            url: "https://github.com/owner/repo/pull/123",
            nodeId: "PR_123",
        },
    };

    test("a review that landed before a crash is not posted again", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: reviewScripts({ structured: approvedReview }),
            reviewPosted: true,
        });
        await harness.store.beginGitHubIntent({
            kind: "pr-review",
            pullRequest: 123,
            commitSha: adoptedHead,
            round: 1,
        });

        await runWith(harness, withDraft);

        expect(harness.prReviews).toHaveLength(0);
        expect(harness.trace).toContain("pr:ready");
        expect(harness.store.has(IssueArtifactKind.GitHubIntent)).toBe(false);
    });

    test("a review that never reached GitHub is posted once with its round marker", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: reviewScripts({ structured: approvedReview }),
            reviewPosted: false,
        });
        await harness.store.beginGitHubIntent({
            kind: "pr-review",
            pullRequest: 123,
            commitSha: adoptedHead,
            round: 1,
        });

        await runWith(harness, withDraft);

        expect(harness.prReviews).toHaveLength(1);
        expect(harness.prReviews[0]?.body).toContain("ralphie:review round=1");
    });

    test("a ready draft that landed before a crash is not marked ready again", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: reviewScripts({ structured: approvedReview }),
            deliveryLookup: {
                lookupByBranch: async () => ({
                    ...draftPullRequest,
                    number: 123,
                    draft: false,
                    headSha: adoptedHead,
                }),
            },
        });
        await harness.store.beginGitHubIntent({
            kind: "pr-ready",
            pullRequest: 123,
        });

        await runWith(harness, withDraft);

        expect(harness.trace).not.toContain("pr:ready");
    });

    test("a normal run leaves no intent behind after its review and ready", async () => {
        const harness = await makeImplementationHarness({
            scripts: implementAndApprove,
        });

        await runWith(harness);

        expect(harness.trace).toContain("pr:ready");
        expect(harness.store.has(IssueArtifactKind.GitHubIntent)).toBe(false);
    });
});

describe("fixes resume the implementer session", () => {
    const implement: FakeScript = {
        titlePrefix: "Implement issue #42",
        result: { structured: implementationChanged },
    };
    const redOnce = (): IssueVerificationService => {
        let calls = 0;
        return {
            stagedTreeSha: async () => TREE_SHA,
            verify: async () => {
                calls += 1;
                if (calls === 1) {
                    throw new VerificationCommandError({
                        stagedTreeSha: TREE_SHA,
                        commands: [
                            {
                                command: "bun test",
                                exitCode: 1,
                                stdout: "",
                                stderr: "boom in parser",
                            },
                        ],
                    });
                }
                return {
                    stagedTreeSha: TREE_SHA,
                    commands: [
                        {
                            command: "test",
                            exitCode: 0,
                            stdout: "",
                            stderr: "",
                        },
                    ],
                };
            },
        };
    };
    const execute = (harness: {
        readonly executor: ImplementationExecutorService;
        readonly context: IssueExecutionContext;
        readonly store: IssueArtifactStore;
    }) =>
        harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
    const fixRequests = (
        requests: ReadonlyArray<SessionRequest>,
        titlePrefix: string,
    ) => requests.filter(({ title }) => title?.startsWith(titlePrefix));
    const blockThenApprove = (served: number, blocked = 1) => ({
        structured:
            served <= blocked
                ? changesRequestedReview(`Finding ${served}`)
                : approvedReview,
    });

    test("a verification failure resumes the implementer with /diagnosing-bugs", async () => {
        const harness = await makeImplementationHarness({
            verification: redOnce(),
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
                {
                    titlePrefix: "Repair verification for issue #42",
                    result: {},
                },
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        const [repair] = fixRequests(
            harness.requests,
            "Repair verification for issue #42",
        );
        expect(repair?.role).toBe("fixer");
        expect(repair?.resumeSessionID).toBe("session-1");
        expect(repair?.prompt).toContain("/diagnosing-bugs");
        expect(repair?.prompt).toContain("boom in parser");
    });

    test("a review failure resumes the implementer with /implement and the findings", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts((served) => blockThenApprove(served)),
                { titlePrefix: "Address review for issue #42", result: {} },
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        const [fix] = fixRequests(
            harness.requests,
            "Address review for issue #42",
        );
        expect(fix?.resumeSessionID).toBe("session-1");
        expect(fix?.prompt).toContain("/implement");
        expect(fix?.prompt).toContain("Finding 1");
    });

    test("the next fix continues the session that did the last fix", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts((served) => blockThenApprove(served, 2)),
                { titlePrefix: "Address review for issue #42", result: {} },
            ],
        });
        await execute(harness);
        const fixes = fixRequests(
            harness.requests,
            "Address review for issue #42",
        );
        expect(fixes).toHaveLength(2);
        const firstFix = harness.creates.find(({ title }) =>
            title?.startsWith("Address review for issue #42 (attempt 1)"),
        );
        expect(fixes[1]?.resumeSessionID).toBe(firstFix?.sessionID);
    });

    test("a failed resume falls back to a fresh fixer session", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts((served) => blockThenApprove(served)),
                {
                    titlePrefix: "Address review for issue #42",
                    result: (_served, request) =>
                        request.resumeSessionID === undefined
                            ? {}
                            : { error: true },
                },
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        const fixes = fixRequests(
            harness.requests,
            "Address review for issue #42",
        );
        expect(fixes).toHaveLength(2);
        expect(fixes[0]?.resumeSessionID).toBe("session-1");
        expect(fixes[1]?.resumeSessionID).toBeUndefined();
        expect(fixes[1]?.role).toBe("fixer");
        expect(fixes[1]?.prompt).toContain("fresh context");
        expect(fixes[1]?.prompt).toContain("Finding 1");
        expect(
            harness.events.some(
                (event) =>
                    event.status === "info" &&
                    event.message.includes("fresh fixer session"),
            ),
        ).toBe(true);
        expect(
            harness.events.some(
                (event) =>
                    event.stage === "review-fix" && event.status === "failed",
            ),
        ).toBe(false);
    });

    test("verification fixes still stop at their budget while resuming", async () => {
        const harness = await makeImplementationHarness({
            budgets: { verificationFixes: 2 },
            verification: {
                stagedTreeSha: async () => TREE_SHA,
                verify: async () => {
                    throw new VerificationCommandError({
                        stagedTreeSha: TREE_SHA,
                        commands: [
                            {
                                command: "bun test",
                                exitCode: 1,
                                stdout: "",
                                stderr: "still red",
                            },
                        ],
                    });
                },
            },
            scripts: [
                implement,
                {
                    titlePrefix: "Repair verification for issue #42",
                    result: {},
                },
            ],
        });
        const outcome = await execute(harness);
        expect(outcome.kind).toBe(IssueExecutionOutcomeKind.HandOff);
        expect(
            fixRequests(harness.requests, "Repair verification for issue #42"),
        ).toHaveLength(2);
    });
});
describe("no-change implementation attempts", () => {
    const implement: FakeScript = {
        titlePrefix: "Implement issue #42",
        result: { structured: implementationChanged },
    };
    const resolver = (
        status: "resolved" | "unresolved",
        summary: string,
    ): FakeScript => ({
        titlePrefix: "Verify resolution of issue #42",
        result: { structured: { status, summary, evidence: ["checked"] } },
    });
    const execute = (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
        extra: { unresolvedResolution?: IssueResolutionDecision } = {},
    ) =>
        extra.unresolvedResolution === undefined
            ? makeIssueExecutorService(
                  { forIssue: async () => harness.store },
                  harness.executor,
              ).execute(harness.context)
            : harness.executor.execute({
                  context: harness.context,
                  artifacts: harness.store,
                  ...extra,
              });
    const implementPrompts = (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
    ) =>
        harness.fullPrompts.filter(({ title }) =>
            title.startsWith("Implement issue #42"),
        );

    test("completes as already-resolved when the verifier confirms it", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: () => false,
            scripts: [implement, resolver("resolved", "Already done.")],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.Completed,
            completion: "already-resolved",
            resolutionSummary: "Already done.",
        });
        expect(harness.trace).not.toContain("ops:commit");
        expect(harness.trace).not.toContain("ops:push");
        expect(harness.requests.map(({ title }) => title)).toEqual([
            "Implement issue #42",
            "Verify resolution of issue #42",
        ]);
    });

    test("retries with the verifier's summary while attempts remain", async () => {
        const harness = await makeImplementationHarness({
            hasStaged: (call) => call >= 2,
            scripts: [
                implement,
                resolver("unresolved", "The parser still ignores flags."),
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        const prompts = implementPrompts(harness);
        expect(prompts).toHaveLength(2);
        expect(prompts[1]?.prompt).toContain("implementation attempt 2");
        expect(prompts[1]?.prompt).toContain("The parser still ignores flags.");
    });

    test("fails exhausted on the final attempt and hands the issue off", async () => {
        const harness = await makeImplementationHarness({
            budgets: { implementationAttempts: 2 },
            hasStaged: () => false,
            scripts: [
                implement,
                resolver("unresolved", "Nothing was changed."),
            ],
        });
        const outcome = await execute(harness);
        expect(implementPrompts(harness)).toHaveLength(2);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            diagnosticsPath: "/diag/hand-off",
            summary: expect.stringContaining(
                "remains unresolved after 2 no-change implementation attempts",
            ),
        });
        expect(harness.trace).not.toContain("ops:push");
    });

    test("an earlier unresolved verification drives the first prompt", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        const outcome = await execute(harness, {
            unresolvedResolution: {
                status: IssueResolutionStatus.Unresolved,
                summary: "The checkout lacks the flag.",
                evidence: ["no --flag in options.ts"],
            },
        });
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        const [first] = implementPrompts(harness);
        expect(first?.prompt).toContain("rejected an earlier tentative");
        expect(first?.prompt).toContain("The checkout lacks the flag.");
        expect(first?.prompt).toContain("no --flag in options.ts");
    });
});

describe("implementation executor failure accounting", () => {
    const implement: FakeScript = {
        titlePrefix: "Implement issue #42",
        result: { structured: implementationChanged },
    };
    const execute = (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
    ) =>
        harness.executor.execute({
            context: harness.context,
            artifacts: harness.store,
        });
    const titled = (
        harness: Awaited<ReturnType<typeof makeImplementationHarness>>,
        prefix: string,
    ) => harness.prompts.filter(({ title }) => title.startsWith(prefix));
    const redVerification: IssueVerificationService = {
        stagedTreeSha: async () => TREE_SHA,
        verify: async () => {
            throw new VerificationCommandError({
                stagedTreeSha: TREE_SHA,
                commands: [
                    {
                        command: "bun test",
                        exitCode: 1,
                        stdout: "",
                        stderr: "red",
                    },
                ],
            });
        },
    };

    test("a needs_attention result the verifier rejects continues with the fallback commit message", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { structured: implementationHandoff },
                },
                {
                    titlePrefix: VERIFIER_TITLE,
                    result: {
                        structured: {
                            disposition: HandOffDisposition.Actionable,
                        },
                    },
                },
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        expect(harness.candidateSubjects).toEqual(["Address issue #42"]);
        expect(harness.commitMessages).toEqual([
            { subject: "Address issue #42", body: "Ralphie-Run: test-run" },
        ]);
        expect(harness.recoveryInputs).toHaveLength(0);
    });

    test("an implementer timeout is a failed attempt that retries", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    count: 1,
                    result: { error: true, failureKind: "timeout" },
                },
                implement,
                ...reviewScripts({ structured: approvedReview }),
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
        });
        const implementers = harness.fullPrompts.filter(({ title }) =>
            title.startsWith("Implement issue #42"),
        );
        expect(implementers).toHaveLength(2);
        expect(implementers[1]?.prompt).toContain("implementation attempt 2");
        expect(implementers[1]?.prompt).toContain("timed out");
        expect(harness.recoveryInputs).toHaveLength(0);
    });

    test("implementer timeouts hand off once the attempts are used up", async () => {
        const harness = await makeImplementationHarness({
            budgets: { implementationAttempts: 2 },
            scripts: [
                {
                    titlePrefix: "Implement issue #42",
                    result: { error: true, failureKind: "timeout" },
                },
            ],
        });
        const outcome = await execute(harness);
        expect(titled(harness, "Implement issue #42")).toHaveLength(2);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            summary: expect.stringContaining("timeout"),
        });
        expect(harness.trace).not.toContain("ops:push");
    });

    test("a fixer timeout hands off without another implementation attempt", async () => {
        const harness = await makeImplementationHarness({
            verification: redVerification,
            scripts: [
                implement,
                {
                    titlePrefix: "Repair verification for issue #42",
                    result: { error: true, failureKind: "timeout" },
                },
            ],
        });
        const outcome = await execute(harness);
        expect(outcome.kind).toBe(IssueExecutionOutcomeKind.HandOff);
        expect(titled(harness, "Implement issue #42")).toHaveLength(1);
        expect(harness.trace).not.toContain("ops:push");
    });

    test("a read-only role denied access leaves the verified candidate pushed", async () => {
        const harness = await makeImplementationHarness({
            scripts: [
                implement,
                {
                    titlePrefix: "Review standards for issue #42",
                    result: { error: true, failureKind: "access" },
                },
                {
                    titlePrefix: "Review spec for issue #42",
                    result: { structured: approvedSpecReview },
                },
            ],
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.ImplementationExhausted,
            summary: expect.stringContaining("access"),
        });
        expect(harness.trace).toContain("ops:commit");
        expect(harness.trace).toContain("ops:push");
        expect(harness.pushedShas).toHaveLength(1);
    });

    test("a verification repair that changes the approved tree on the last round fails instead of re-reviewing", async () => {
        let verifications = 0;
        const green = (stagedTreeSha: string) => ({
            stagedTreeSha,
            commands: [
                { command: "test", exitCode: 0, stdout: "", stderr: "" },
            ],
        });
        const harness = await makeImplementationHarness({
            budgets: { reviewRounds: 1 },
            scripts: [
                implement,
                ...reviewScripts({ structured: approvedReview }),
                {
                    titlePrefix: "Repair verification for issue #42",
                    result: {},
                },
            ],
            verification: {
                stagedTreeSha: async () => TREE_SHA,
                verify: async () => {
                    verifications += 1;
                    if (verifications === 2) {
                        throw new VerificationCommandError({
                            stagedTreeSha: TREE_SHA,
                            commands: [
                                {
                                    command: "test",
                                    exitCode: 1,
                                    stdout: "",
                                    stderr: "boom",
                                },
                            ],
                        });
                    }
                    return green(verifications < 2 ? TREE_SHA : "9".repeat(40));
                },
            },
        });
        const outcome = await execute(harness);
        expect(outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            summary: expect.stringContaining(
                "changed the staged tree after the final review attempt",
            ),
        });
        expect(titled(harness, "Review standards for issue #42")).toHaveLength(
            1,
        );
        expect(harness.trace).toContain("ops:commit");
        expect(harness.trace).toContain("ops:push");
    });
});
test("foreign movement on a delivery branch hands off without another push", async () => {
    const harness = await makeImplementationHarness({
        remoteSafetyFailure: new GitRemoteSafetyError({
            kind: "diverged-base",
            policy: "require-expected-base",
            message: "Delivery branch moved externally.",
        }),
        scripts: [
            {
                titlePrefix: "Implement issue #42",
                result: { structured: implementationChanged },
            },
        ],
    });
    const outcome = await harness.executor.execute({
        context: harness.context,
        artifacts: harness.store,
    });
    expect(outcome).toMatchObject({
        kind: IssueExecutionOutcomeKind.HandOff,
        reason: HandOffReason.NeedsHumanJudgment,
    });
    expect(harness.pushedShas).toEqual([]);
});