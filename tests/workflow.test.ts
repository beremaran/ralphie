import { exitCodeForError } from "../src/workflow/exit-code.ts";
import { sessionFailure, sessionRequest } from "../src/agent/sessions.ts";
import type { IssueSettings } from "../src/workflow/ports.ts";
import type { Clock } from "../src/run/ports.ts";
import { CONTINUE_PROMPT } from "../src/workflow/app/stall.ts";
import { describe, expect, test } from "bun:test";

import { type GitRepositoryService } from "../src/git/ports.ts";
import { type GitRepositoryInvariantService } from "../src/git/ports.ts";
import { type GitIssueCheckpointService } from "../src/git/ports.ts";
import { type GitIssueOperationsService } from "../src/git/ports.ts";
import { type GitHubConnectionService } from "../src/github/ports.ts";
import { type GitHubIssueMutationService } from "../src/github/ports.ts";
import {
    type GitHubHandOffInput,
    type GitHubHandOffService,
} from "../src/github/ports.ts";
import { type GitHubIssuesService } from "../src/github/ports.ts";
import { type GitHubTriageService } from "../src/github/ports.ts";
import { type TriageService } from "../src/issues/app/triage.ts";
import { type TriageResult } from "../src/issues/domain/triage.ts";
import { type GitHubIssue } from "../src/github/domain.ts";
import {
    type IssueExecutionContext,
    type IssueExecutionOutcome,
    IssueExecutionOutcomeKind,
} from "../src/issues/app/execution-model.ts";
import {
    makeIssueExecutorService,
    type IssueExecutorService,
} from "../src/issues/app/issue-routing.ts";
import {
    IssueArtifactKind,
    type IssueArtifactStoreService,
    makeIssueArtifactStore,
    issueFreshnessFingerprint,
} from "../src/issues/app/artifacts.ts";
import { defaultRoles } from "./shared/agent-sessions.ts";
import { makeFakeHarness } from "./shared/fake-harness.ts";
import { resolveRoleAssignments } from "../src/harness/app/roles.ts";
import type {
    ProgressReporterService,
    ProgressUpdate,
} from "../src/progress/ports.ts";
import { makeTestProgressRecorder } from "./shared/progress-recorder.ts";
import { countingIds, fixedClock, testLayout } from "./shared/test-values.ts";
import { type RunStateStoreService } from "../src/run/ports.ts";
import {
    type RunState,
    RunStateStatus,
    runStateSchema,
} from "../src/run/state.ts";
import { type WorkspaceService } from "../src/workspace/ports.ts";
import { workflow } from "../src/workflow/workflow.ts";
import { makeRunControl } from "../src/run/app/run-control.ts";
import { holdSessionsWhilePaused } from "../src/run/app/run-control.ts";
import type { HarnessService } from "../src/harness/ports.ts";
import { makeIssueSlotPool } from "../src/workflow/app/issue-slots.ts";
import { IssueOrder, IssueSort } from "../src/github/domain.ts";
import type { IssueWorkflowRuntime } from "../src/runtime.ts";
import { RalphieError } from "../src/shared/error.ts";
import {
    HandOffDisposition,
    HandOffReason,
} from "../src/issues/domain/decisions.ts";

const firstIssue: GitHubIssue = {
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
const secondIssue: GitHubIssue = {
    ...firstIssue,
    number: 43,
    title: "Second test issue",
    url: "https://github.com/owner/repo/issues/43",
};

type TestRuntimeOptions = {
    readonly outcomes?: ReadonlyArray<IssueExecutionOutcome>;
    readonly issueLists?: ReadonlyArray<ReadonlyArray<GitHubIssue>>;
    readonly refreshIssues?: ReadonlyArray<GitHubIssue>;
    readonly refreshFailure?: RalphieError;
    readonly githubFailure?: RalphieError;
    readonly gitFailure?: RalphieError;
    readonly removeFailure?: RalphieError;
    readonly closeFailure?: RalphieError;
    readonly abortOnExecute?: AbortController;
    readonly abortAt?: "github" | "repository" | "issues" | "agent" | "between";
    readonly abortController?: AbortController;
    readonly captureStart?: number;
    readonly executionContexts?: IssueExecutionContext[];
    readonly executeGate?: (context: IssueExecutionContext) => Promise<void>;
    readonly issueExecutor?: IssueExecutorService;
    readonly artifactStore?: IssueArtifactStoreService;
    readonly refreshedIssues?: Readonly<Record<number, GitHubIssue>>;
    readonly handOffService?: GitHubHandOffService;
    readonly triageService?: TriageService;
    readonly githubTriage?: GitHubTriageService;
    readonly onStateSave?: (state: RunState) => void;
    /** Native sub-issues exposed by the tracker. */
    readonly parentSubIssues?: ReadonlyArray<GitHubIssue>;
    readonly blockers?: Readonly<Record<number, ReadonlyArray<GitHubIssue>>>;
    readonly listBlockedBy?: (
        repository: string,
        issueNumber: number,
    ) => Promise<ReadonlyArray<GitHubIssue>>;
};

const testRuntime = (
    calls: string[],
    savedStates: RunState[],
    options: TestRuntimeOptions = {},
    progressEvents: ProgressUpdate[] = [],
): IssueWorkflowRuntime => {
    let listIndex = 0;
    const artifactStores = new Map<
        number,
        Awaited<ReturnType<typeof makeIssueArtifactStore>>
    >();
    let refreshIndex = 0;
    let outcomeIndex = 0;
    const closedIssues = new Set<number>();
    let captureIndex = options.captureStart ?? 0;
    const outcomes = options.outcomes ?? [
        {
            kind: IssueExecutionOutcomeKind.Completed,
            completion: "pushed-commit",
            commitSha: "abc123",
            reviewCount: 1,
        },
    ];
    const issueLists = options.issueLists ?? [[firstIssue]];

    const githubConnection: GitHubConnectionService = {
        connect: async () => {
            calls.push("initializeGitHub");
            if (options.abortAt === "github") options.abortController?.abort();
            if (options.githubFailure) throw options.githubFailure;
        },
    };
    const repository: GitRepositoryService = {
        createWorktree: async () => {},
        removeWorktree: async () => {},
        worktreeHead: async () => undefined,
        verifyInstalled: async () => {
            calls.push("verifyGitInstalled");
            if (options.gitFailure) throw options.gitFailure;
        },
        prepare: async (repo, branch, workspace, destinationPath) => {
            calls.push(`prepareRepository:${repo}:${branch}:${workspace}`);
            if (options.abortAt === "repository")
                options.abortController?.abort();
            return {
                path: destinationPath ?? `${workspace}/repo`,
                branch: branch ?? "main",
                cloned: true,
                branchChanged: branch !== "main",
                cleaned: false,
            };
        },
    };
    const invariant: GitRepositoryInvariantService = {
        capture: async () => ({
            branch: "develop",
            head: `head-${captureIndex++}`,
        }),
        verify: async () => {},
    };
    const checkpoint: GitIssueCheckpointService = {
        capture: async () => ({ branch: "develop", sha: "a".repeat(40) }),
        createPatch: async () => "",
        restore: async () => {
            calls.push("restoreCheckout");
        },
    };
    const githubIssues: GitHubIssuesService = {
        refresh: async (_repo, issueNumber) => {
            calls.push(`refreshIssue:${issueNumber}`);
            if (options.refreshFailure) throw options.refreshFailure;
            const configured =
                options.refreshIssues?.[
                    Math.min(
                        refreshIndex,
                        (options.refreshIssues?.length ?? 1) - 1,
                    )
                ];
            refreshIndex += 1;
            return (
                configured ??
                options.refreshedIssues?.[issueNumber] ??
                issueLists
                    .flat()
                    .find(({ number }) => number === issueNumber) ??
                firstIssue
            );
        },
        listOpen: async (repo, filters) => {
            calls.push(
                `listIssues:${repo}:${filters.labels.join(",")}:${filters.sort}:${filters.order}`,
            );
            if (options.abortAt === "issues") options.abortController?.abort();
            const result =
                issueLists[Math.min(listIndex, issueLists.length - 1)] ?? [];
            listIndex += 1;
            return result;
        },
    };
    const mutations: GitHubIssueMutationService = {
        close: async (_repository, issueNumber) => {
            calls.push(`closeIssue:${issueNumber}`);
            if (options.closeFailure) throw options.closeFailure;
            closedIssues.add(issueNumber);
            return (
                issueLists
                    .flat()
                    .find(({ number }) => number === issueNumber) ?? firstIssue
            );
        },
    };
    const operations: GitIssueOperationsService = {
        stageAll: async () => {},
        readStagedBinaryDiff: async () => "",
        hasStagedChanges: async () => false,
        commit: async () => ({ sha: "a".repeat(40), treeSha: "b".repeat(40) }),
        commitCandidate: async () => ({
            sha: "c".repeat(40),
            treeSha: "b".repeat(40),
        }),
        readRangeDiff: async () => "",
        squashCandidates: async () => {},
        push: async (_path, branch) => {
            calls.push(`pushBranch:${branch}`);
        },
    };
    const issueExecutor: IssueExecutorService = options.issueExecutor ?? {
        execute: async (context) => {
            options.executionContexts?.push({ ...context });
            if (options.executeGate !== undefined)
                await options.executeGate(context);
            calls.push(
                `executeIssue:${context.issue.number}:${context.repositoryPath}:${context.targetBranch}:${context.agent.roles.implementer.harness}`,
            );
            if (options.abortOnExecute !== undefined) {
                options.abortOnExecute.abort();
                throw new RalphieError({ message: "agent interrupted" });
            }
            const result =
                outcomes[Math.min(outcomeIndex, outcomes.length - 1)];
            outcomeIndex += 1;
            if (result === undefined) throw new Error("Missing test outcome");
            if (options.abortAt === "between") options.abortController?.abort();
            return result;
        },
    };
    const stateStore: RunStateStoreService = {
        save: async (_path, state) => {
            const saved = structuredClone(state);
            savedStates.push(saved);
            options.onStateSave?.(saved);
        },
    };
    const workspace: WorkspaceService = {
        prepare: async (path) => {
            calls.push(`prepareWorkspace:${path}`);
        },
        remove: async (path) => {
            calls.push(`removeWorkspace:${path}`);
            if (options.removeFailure) throw options.removeFailure;
        },
    };
    const progressRecorder = makeTestProgressRecorder(progressEvents);
    const progress: ProgressReporterService = progressRecorder;
    const relationships = {
        listSubIssues: async () => options.parentSubIssues ?? [],
        listBlockedBy:
            options.listBlockedBy ??
            (async (_repository: string, issueNumber: number) =>
                (options.blockers?.[issueNumber] ?? []).map((blocker) => ({
                    ...blocker,
                    state:
                        closedIssues.has(blocker.number) &&
                        blocker.url.startsWith("https://github.com/owner/repo/")
                            ? ("closed" as const)
                            : blocker.state,
                }))),
    };
    return {
        githubConnection,
        githubIssues,
        githubIssueRelationships: relationships,
        githubIssueMutations: mutations,
        githubHandOff: options.handOffService ?? {
            handOff: async () => ({ comment: "created", commentId: 7 }),
        },
        gitRepository: repository,
        gitRepositoryInvariant: invariant,
        gitIssueCheckpoint: checkpoint,
        gitIssueOperations: operations,
        githubTriage: options.githubTriage ?? {
            promote: async () => ({ comment: "created" }),
            explainImplemented: async () => ({ comment: "created" }),
        },
        triage: options.triageService ?? {
            triage: async () => {
                throw new Error("Triage must not run in this test");
            },
        },
        issueExecutor,
        harness: makeFakeHarness().service,
        progress,
        runStateStore: stateStore,
        layout: testLayout(),
        clock: fixedClock(),
        ids: countingIds("test"),
        workspace,
        issueArtifactStore: {
            forIssue: async (issueNumber) => {
                const existing = artifactStores.get(issueNumber);
                if (existing !== undefined) return existing;
                const created = await makeIssueArtifactStore(issueNumber);
                artifactStores.set(issueNumber, created);
                return created;
            },
        },
    };
};

const issueWorkCallPrefixes = [
    "executeIssue:",
    "pushBranch:",
    "closeIssue:",
    "restoreCheckout",
] as const;

const expectNoIssueWork = (calls: ReadonlyArray<string>): void => {
    expect(
        calls.filter((call) =>
            issueWorkCallPrefixes.some((prefix) => call.startsWith(prefix)),
        ),
    ).toEqual([]);
};

const expectCallOrder = (
    calls: ReadonlyArray<string>,
    expected: ReadonlyArray<string>,
): void => {
    const expectedCalls = new Set(expected);
    expect(calls.filter((call) => expectedCalls.has(call))).toEqual([
        ...expected,
    ]);
};

type ExecutionRoute = "actionable" | "hand-off";

/** Exercise workflow routing through the real issue-executor outcome contract. */
const implementationRouteExecutor = (
    calls: string[],
    routes: Readonly<Record<number, ExecutionRoute>>,
): IssueExecutorService => {
    const stores = new Map<
        number,
        Awaited<ReturnType<typeof makeIssueArtifactStore>>
    >();
    const artifacts: IssueArtifactStoreService = {
        forIssue: async (issueNumber, _scope) => {
            const existing = stores.get(issueNumber);
            if (existing !== undefined) return existing;
            const created = await makeIssueArtifactStore(issueNumber);
            const tracked = {
                ...created,
                write: async (kind, value, writeSignal) => {
                    await created.write(kind, value, writeSignal);
                    calls.push(`artifact:${issueNumber}:${kind}`);
                },
            } satisfies Awaited<
                ReturnType<IssueArtifactStoreService["forIssue"]>
            >;
            stores.set(issueNumber, tracked);
            return tracked;
        },
    };
    return makeIssueExecutorService(artifacts, {
        execute: async ({ context }) => {
            if (routes[context.issue.number] === "hand-off") {
                const decision = {
                    disposition: HandOffDisposition.HandOff as const,
                    reason: HandOffReason.ExternalDependency,
                    summary: "A prerequisite is still open.",
                    evidence: ["Issue body links the open prerequisite."],
                    questions: ["Complete the prerequisite, then retry."],
                };
                const store = await artifacts.forIssue(context.issue.number);
                await store.write(IssueArtifactKind.HandOffDecision, {
                    decision,
                    fingerprint: issueFreshnessFingerprint(context.issue),
                });
                const { disposition: _, ...details } = decision;
                return {
                    kind: IssueExecutionOutcomeKind.HandOff,
                    ...details,
                    artifactPath: context.runLayout.issueArtifactsPath(
                        context.issue.number,
                    ),
                };
            }
            calls.push(`implementation:${context.issue.number}`);
            calls.push(
                `directPush:${context.issue.number}:${context.targetBranch}`,
            );
            return {
                kind: IssueExecutionOutcomeKind.Completed,
                completion: "pushed-commit",
                commitSha: `commit-${context.issue.number}`,
                reviewCount: 1,
            };
        },
    });
};

const baseOptions = {
    repo: "owner/repo",
    branch: "develop",
    issueFilters: {
        labels: ["bug"],
        sort: IssueSort.Created,
        order: IssueOrder.Ascending,
    },
    roles: defaultRoles(),
    workspace: "/tmp/ralphie",
    runId: "test-run",
} as const;

/** Lets queued callbacks and microtasks run before the next check. */
const settleTurns = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 0));

/** Polls until the condition holds; fails the test if it never does. */
const waitUntil = async (condition: () => boolean): Promise<void> => {
    for (let turn = 0; turn < 500 && !condition(); turn += 1) {
        await settleTurns();
    }
    if (!condition()) throw new Error("The expected run state never occurred.");
};

const stallEvents = (
    events: ReadonlyArray<ProgressUpdate>,
): ReadonlyArray<ProgressUpdate> =>
    events.filter((event) => event.stage === "stall");

/**
 * Runs each issue's implementer session through the guarded harness the
 * workflow hands the executor, as the real executors do.
 */
const sessionExecutor = (calls: string[]): IssueExecutorService => ({
    execute: async (context) => {
        const outcome = await context.agent.harness.run({
            role: "implementer",
            issue: context.issue.number,
            harness: "claude",
            prompt: "Implement the issue.",
            directory: context.repositoryPath,
            access: "safe",
            timeoutMs: 60_000,
        });
        calls.push(
            `session:${context.issue.number}:${outcome.ok ? "ok" : outcome.failure.kind}`,
        );
        if (!outcome.ok) throw sessionFailure("implementer", outcome.failure);
        return {
            kind: IssueExecutionOutcomeKind.Completed,
            completion: "pushed-commit",
            commitSha: "abc123",
            reviewCount: 1,
        };
    },
});

describe("workflow", () => {
    test("isolates each run and executes issues in disposable worktrees", async () => {
        const calls: string[] = [];
        const contexts: IssueExecutionContext[] = [];
        const runtime = testRuntime(calls, [], { executionContexts: contexts });
        const worktrees: string[] = [];
        const removed: string[] = [];
        const isolatedRuntime = {
            ...runtime,
            gitRepository: {
                ...runtime.gitRepository,
                createWorktree: async (_clone: string, path: string) => {
                    worktrees.push(path);
                },
                removeWorktree: async (_clone: string, path: string) => {
                    removed.push(path);
                },
            },
        };
        await workflow(baseOptions, isolatedRuntime);
        expect(calls).toContain("removeWorkspace:/tmp/ralphie/test-run");
        expect(worktrees).toEqual(["/tmp/ralphie/test-run/issues/42"]);
        expect(contexts[0]?.repositoryPath).toBe(
            "/tmp/ralphie/test-run/issues/42",
        );
        expect(removed).toEqual(worktrees);
    });

    test("retains the issue worktree when Stop ends its stalled session", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const control = makeRunControl();
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    { failure: { kind: "model", message: "Unknown model x" } },
                ],
            },
        });
        const runtime = testRuntime(
            calls,
            states,
            {
                issueLists: [[firstIssue]],
                issueExecutor: sessionExecutor(calls),
            },
            events,
        );
        const removed: string[] = [];
        const run = workflow(baseOptions, {
            ...runtime,
            gitRepository: {
                ...runtime.gitRepository,
                removeWorktree: async (_clone, path) => {
                    removed.push(path);
                },
            },
            harness: fake.service,
            runControl: control,
        });
        await waitUntil(() => stallEvents(events).length === 1);
        control.stop();
        await run;
        expect(removed).toEqual([]);
    });

    test("executes an issue, persists completion, releases the agent, and cleans up", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const summary = await workflow(
            {
                ...baseOptions,
                roles: resolveRoleAssignments({
                    harnesses: { codex: { model: "gpt-5", effort: "high" } },
                    roles: { default: "codex" },
                }),
            },
            testRuntime(calls, states, {}, events),
        );
        expect(summary.counts.completed).toBe(1);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        const started = states.find(({ inFlight }) =>
            inFlight?.some(({ stage }) => stage === "issue-execution"),
        );
        expect(started?.inFlight).toMatchObject([
            {
                issueNumber: 42,
                stage: "issue-execution",
            },
        ]);
        expect(
            runStateSchema.parse({
                ...started,
                inFlight: [
                    {
                        issueNumber: 42,
                        stage: "preflight",
                        checkpoint: { branch: "develop", head: "a".repeat(40) },
                    },
                ],
            }).inFlight?.[0]?.stage,
        ).toBe("preflight");
        const resumed = runStateSchema.parse({
            ...started,
            maxDecompositionDepth: 5,
            roles: { ...started?.roles, decomposer: { harness: "claude" } },
            outcomes: [
                {
                    issueNumber: 7,
                    outcome: { kind: "decomposed", childIssueNumbers: [8] },
                },
            ],
        });
        expect(resumed).not.toHaveProperty("maxDecompositionDepth");
        expect(resumed.roles).not.toHaveProperty("decomposer");
        expect(resumed.outcomes[0]?.outcome.kind).toBe(
            IssueExecutionOutcomeKind.Skipped,
        );
        const reviewEscalation = runStateSchema.safeParse({
            ...started,
            outcomes: [
                {
                    issueNumber: 9,
                    outcome: { kind: "escalated", reviewCount: 3 },
                },
            ],
        });
        expect(reviewEscalation.success).toBe(true);
        expect(reviewEscalation.data?.outcomes[0]?.outcome.kind).toBe(
            IssueExecutionOutcomeKind.Skipped,
        );
        const { "hand-off-verifier": verifier, ...legacyRoles } =
            started?.roles ?? baseOptions.roles;
        expect(
            runStateSchema.parse({
                ...started,
                roles: { ...legacyRoles, preflight: verifier },
            }).roles["hand-off-verifier"],
        ).toEqual({
            harness: "codex",
            approval: "safe",
            model: "gpt-5",
            effort: "high",
        });
        expect(states.at(-1)?.queue.completedIssueNumbers).toEqual([42]);
        expect(calls).toEqual([
            "removeWorkspace:/tmp/ralphie/test-run",
            "prepareWorkspace:/tmp/ralphie/test-run",
            "initializeGitHub",
            "verifyGitInstalled",
            "prepareRepository:owner/repo:develop:/tmp/ralphie/test-run",
            "listIssues:owner/repo:bug:created:asc",
            "refreshIssue:42",
            "executeIssue:42:/tmp/ralphie/test-run/issues/42:develop:codex",
            "refreshIssue:42",
            "closeIssue:42",
            "removeWorkspace:/tmp/ralphie/test-run",
        ]);
        expect(events.some(({ stage }) => stage === "issue-execution")).toBe(
            true,
        );
    });

    test("completed issues are closed without any hand-off", async () => {
        const calls: string[] = [];
        let handedOff = false;
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                handOffService: {
                    handOff: async () => {
                        handedOff = true;
                        return { comment: "created", commentId: 1 };
                    },
                },
            }),
        );

        expect(summary.counts.completed).toBe(1);
        expect(handedOff).toBeFalse();
        expect(calls).toContain("closeIssue:42");
    });

    test("defers an issue needing attention and continues with the queue", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const summary = await workflow(
            { ...baseOptions },
            testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue, secondIssue]],
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.HandOff,
                            reason: HandOffReason.ExternalDependency,
                            summary: "A prerequisite is still open.",
                            evidence: ["Issue body links the prerequisite."],
                            questions: [
                                "Complete the prerequisite, then retry.",
                            ],
                            artifactPath: "/tmp/hand-off.json",
                        },
                        {
                            kind: IssueExecutionOutcomeKind.Completed,
                            completion: "pushed-commit",
                            commitSha: "second-sha",
                        },
                    ],
                },
                events,
            ),
        );

        expect(summary.outcomes.map(({ issueNumber }) => issueNumber)).toEqual([
            42, 43,
        ]);
        const handOff = events.find(({ status }) => status === "hand-off");
        expect(handOff).toMatchObject({
            stage: "hand-off",
            current: 1,
            total: 2,
            details: {
                reason: HandOffReason.ExternalDependency,
                summary: "A prerequisite is still open.",
                evidence: ["Issue body links the prerequisite."],
                questions: ["Complete the prerequisite, then retry."],
                artifactPath: "/tmp/hand-off.json",
                queuePosition: 1,
            },
        });
        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(states.at(-1)?.queue.completedIssueNumbers).toEqual([43]);
        expect(calls).not.toContain("closeIssue:42");
        expect(calls).toContain("closeIssue:43");
    });

    test("keeps a confirmed hand-off recovery outcome open with its diagnostics path and no Git or GitHub mutations", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const diagnosticsPath =
            "/tmp/.ralphie/runs/run-1/issues/42/hand-off-abc/changes.patch";
        const summary = await workflow(
            { ...baseOptions },
            testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue, secondIssue]],
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.HandOff,
                            reason: HandOffReason.MissingInformation,
                            summary: "A prerequisite is still open.",
                            evidence: [
                                "Issue body links the open prerequisite.",
                            ],
                            questions: [
                                "Complete the prerequisite, then retry.",
                            ],
                            diagnosticsPath,
                        },
                        {
                            kind: IssueExecutionOutcomeKind.Completed,
                            completion: "pushed-commit",
                            commitSha: "second-sha",
                        },
                    ],
                },
                events,
            ),
        );

        expect(summary.outcomes[0]?.outcome).toMatchObject({
            kind: IssueExecutionOutcomeKind.HandOff,
            reason: HandOffReason.MissingInformation,
            summary: "A prerequisite is still open.",
            evidence: ["Issue body links the open prerequisite."],
            questions: ["Complete the prerequisite, then retry."],
            diagnosticsPath,
        });
        const handOff = events.find(({ status }) => status === "hand-off");
        expect(handOff).toMatchObject({
            details: {
                reason: HandOffReason.MissingInformation,
                summary: "A prerequisite is still open.",
                evidence: ["Issue body links the open prerequisite."],
                questions: ["Complete the prerequisite, then retry."],
                diagnosticsPath,
            },
        });
        expect(states.at(-1)?.outcomes).toContainEqual(
            expect.objectContaining({
                issueNumber: 42,
                outcome: expect.objectContaining({
                    kind: IssueExecutionOutcomeKind.HandOff,
                    diagnosticsPath,
                }),
            }),
        );
        expect(states.at(-1)?.queue.completedIssueNumbers).toEqual([43]);
        expect(calls).not.toContain("closeIssue:42");
        expect(calls).not.toContain("prepareFeatureBranch:");
        expect(calls).not.toContain("pushBranch:");
        expect(calls).toContain("closeIssue:43");
    });

    test("records a hand-off outcome and continues without reporting an ordinary failure", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const summary = await workflow(
            {
                ...baseOptions,
            },
            testRuntime(
                calls,
                states,
                {
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.HandOff,
                            reason: HandOffReason.ExternalDependency,
                            summary: "A prerequisite is still open.",
                            evidence: ["The prerequisite is unresolved."],
                            questions: ["When will it be available?"],
                            artifactPath: "/tmp/hand-off.json",
                        },
                    ],
                },
                events,
            ),
        );
        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(events.some(({ status }) => status === "failed")).toBe(false);
        expect(events).toContainEqual(
            expect.objectContaining({
                stage: "hand-off",
                status: "hand-off",
                details: expect.objectContaining({
                    reason: HandOffReason.ExternalDependency,
                    summary: "A prerequisite is still open.",
                    evidence: ["The prerequisite is unresolved."],
                    questions: ["When will it be available?"],
                    artifactPath: "/tmp/hand-off.json",
                }),
            }),
        );
        expect(events).toContainEqual(
            expect.objectContaining({
                stage: "hand-off",
                status: "succeeded",
                details: expect.objectContaining({ commentId: 7 }),
            }),
        );
        expect(events.some(({ status }) => status === "hand-off")).toBe(true);
        expect(calls).not.toContain("closeIssue:42");
    });

    test("skips dependency-blocked issues without a hand-off and continues", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const blockedIssue: GitHubIssue = {
            ...firstIssue,
            number: 44,
            body: '<!-- ralphie:decomposition root=7 parent=35 key="blocked" depth=2 -->\n\nBlocked work.\n\n## Dependencies\n\n- #42 (prerequisite)',
        };
        const summary = await workflow(
            {
                ...baseOptions,
            },
            testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue, blockedIssue]],
                    blockers: { 44: [firstIssue] },
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.HandOff,
                            reason: HandOffReason.MissingInformation,
                            summary: "The prerequisite needs an answer.",
                            evidence: ["The prerequisite is unanswered."],
                            questions: ["What is the answer?"],
                            route: "hand-off",
                        },
                    ],
                },
                events,
            ),
        );

        // The dependency never completed, so the blocked issue was never
        // handed to the executor or closed, and nothing changed on GitHub.
        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(summary.counts[IssueExecutionOutcomeKind.Skipped]).toBe(1);
        expect(calls).not.toContain("executeIssue:44");
        expect(calls).not.toContain("closeIssue:42");
        expect(calls).not.toContain("closeIssue:44");
        expect(events.some(({ status }) => status === "failed")).toBe(false);
        expect(events).toContainEqual(
            expect.objectContaining({
                stage: "issue-queue",
                status: "skipped",
                issue: { number: 44, title: firstIssue.title },
                message: expect.stringContaining("#42"),
            }),
        );
        const blockedOutcome = states
            .at(-1)
            ?.outcomes.find((entry) => entry.issueNumber === 44)?.outcome;
        if (blockedOutcome?.kind !== IssueExecutionOutcomeKind.Skipped) {
            throw new Error("Expected a skipped outcome for #44.");
        }
        expect(blockedOutcome.reason).toContain("#42");
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toContain(44);
    });

    test("completes with dependency-blocked issues recorded and still pending", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const blockedIssue: GitHubIssue = {
            ...firstIssue,
            number: 44,
            body: '<!-- ralphie:decomposition root=7 parent=35 key="blocked" depth=2 -->\n\nBlocked work.\n\n## Dependencies\n\n- #42 (prerequisite)',
        };
        const summary = await workflow(
            {
                ...baseOptions,
            },
            testRuntime(calls, states, {
                issueLists: [[firstIssue, blockedIssue]],
                blockers: { 44: [firstIssue] },
                outcomes: [
                    {
                        kind: IssueExecutionOutcomeKind.HandOff,
                        reason: HandOffReason.MissingInformation,
                        summary: "The prerequisite needs an answer.",
                        evidence: ["The prerequisite is unanswered."],
                        questions: ["What is the answer?"],
                        route: "hand-off",
                    },
                ],
            }),
        );

        expect(summary.counts[IssueExecutionOutcomeKind.Completed]).toBe(0);
        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(summary.counts[IssueExecutionOutcomeKind.Skipped]).toBe(1);
        expect(summary.outcomes.map(({ issueNumber }) => issueNumber)).toEqual([
            42, 44,
        ]);
        expect(calls).not.toContain("closeIssue:42");
        expect(calls).not.toContain("closeIssue:44");
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toContain(44);
    });

    test("hands off genuine outcomes but leaves dependency-blocked issues untouched", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const blockedIssue: GitHubIssue = {
            ...firstIssue,
            number: 44,
            body: '<!-- ralphie:decomposition root=7 parent=35 key="blocked" depth=2 -->\n\nBlocked work.\n\n## Dependencies\n\n- #42 (prerequisite)',
        };
        const handOffs: Array<{
            readonly issueNumber: number;
            readonly input: GitHubHandOffInput;
        }> = [];
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, states, {
                issueLists: [[firstIssue, blockedIssue]],
                blockers: { 44: [firstIssue] },
                outcomes: [
                    {
                        kind: IssueExecutionOutcomeKind.HandOff,
                        reason: HandOffReason.MissingInformation,
                        summary: "The prerequisite needs an answer.",
                        evidence: ["The prerequisite is unanswered."],
                        questions: ["What is the answer?"],
                        route: "hand-off",
                    },
                ],
                handOffService: {
                    handOff: async (_repo, issueNumber, input) => {
                        handOffs.push({ issueNumber, input });
                        return { comment: "created", commentId: 1 };
                    },
                },
            }),
        );

        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(summary.counts[IssueExecutionOutcomeKind.Skipped]).toBe(1);
        expect(handOffs.map(({ issueNumber }) => issueNumber)).toEqual([
            firstIssue.number,
        ]);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
    });

    test.each([
        [HandOffReason.MissingInformation, "needs-info", "## Triage Notes"],
        [
            HandOffReason.ConflictingRequirements,
            "needs-info",
            "## Triage Notes",
        ],
        [HandOffReason.CannotReproduce, "needs-info", "## Triage Notes"],
        [HandOffReason.OutdatedPremise, "needs-info", "## Triage Notes"],
        [HandOffReason.ExternalDependency, "ready-for-human", "## Hand-off"],
        [
            HandOffReason.ImplementationExhausted,
            "ready-for-human",
            "## Hand-off",
        ],
    ] as const)(
        "hands off %s to %s with the AI disclaimer first",
        async (reason, label, heading) => {
            const calls: string[] = [];
            const handOffs: GitHubHandOffInput[] = [];
            await workflow(
                {
                    ...baseOptions,
                    handOffLabels: {
                        "needs-info": "needs-info",
                        "ready-for-human": "ready-for-human",
                        replaces: [
                            "ready-for-agent",
                            "needs-info",
                            "ready-for-human",
                        ],
                    },
                },
                testRuntime(calls, [], {
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.HandOff,
                            reason,
                            summary: "Why the issue was handed off.",
                            evidence: ["What was established."],
                            questions: ["What happens next?"],
                            diagnosticsPath: "/tmp/diagnostics/issue-42",
                        },
                    ],
                    handOffService: {
                        handOff: async (_repo, _issueNumber, input) => {
                            handOffs.push(input);
                            return { comment: "created", commentId: 1 };
                        },
                    },
                }),
            );

            expect(handOffs).toHaveLength(1);
            const [handOff] = handOffs;
            expect(handOff?.label).toBe(label);
            expect(handOff?.replaceLabels).toEqual([
                "ready-for-agent",
                "needs-info",
                "ready-for-human",
            ]);
            expect(
                handOff?.body.startsWith(
                    "> *This was generated by AI during triage.*",
                ),
            ).toBe(true);
            expect(handOff?.body).toContain(heading);
            expect(handOff?.body).toContain("What happens next?");
            if (label === "ready-for-human") {
                expect(handOff?.body).toContain("/tmp/diagnostics/issue-42");
            }
        },
    );

    test("persists the hand-off outcome before continuing to the next issue", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const executor = implementationRouteExecutor(calls, {
            42: "hand-off",
            43: "actionable",
        });
        let savedOutcome = false;

        const summary = await workflow(
            {
                ...baseOptions,
            },
            testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue, secondIssue]],
                    issueExecutor: executor,
                    onStateSave: (state) => {
                        if (
                            !savedOutcome &&
                            state.inFlight?.some(
                                ({ issueNumber }) => issueNumber === 42,
                            ) === true &&
                            state.checkout?.head === "head-1" &&
                            state.queue.pending
                                .map(({ number }) => number)
                                .join(",") === "42,43" &&
                            state.outcomes.some(
                                ({ issueNumber, outcome }) =>
                                    issueNumber === 42 &&
                                    outcome.kind ===
                                        IssueExecutionOutcomeKind.HandOff,
                            )
                        ) {
                            savedOutcome = true;
                            calls.push("save:hand-off");
                        }
                    },
                },
                events,
            ),
        );

        const pendingState = states.find(
            (state) =>
                state.inFlight?.some(
                    ({ issueNumber }) => issueNumber === 42,
                ) === true &&
                state.outcomes.some(({ issueNumber }) => issueNumber === 42),
        );
        if (pendingState === undefined) {
            throw new Error("Missing persisted hand-off state");
        }
        expect(pendingState).toMatchObject({
            status: RunStateStatus.Active,
            runId: "test-run",
            inFlight: [{ issueNumber: 42, stage: "hand-off" }],
            checkout: { branch: "develop", head: "head-1" },
            queue: {
                pending: [
                    { number: 42, state: "open" },
                    { number: 43, state: "open" },
                ],
                completedIssueNumbers: [],
                processedCount: 0,
            },
        });
        const outcome42 = pendingState.outcomes.find(
            ({ issueNumber }) => issueNumber === 42,
        )?.outcome;
        if (outcome42?.kind !== IssueExecutionOutcomeKind.HandOff) {
            throw new Error("Expected a hand-off outcome for #42.");
        }
        expect(
            "artifactPath" in outcome42 && outcome42.artifactPath,
        ).toBeString();
        expectCallOrder(calls, [
            `artifact:42:${IssueArtifactKind.HandOffDecision}`,
            "save:hand-off",
        ]);
        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(summary.counts.completed).toBe(1);
        expect(calls).toContain("implementation:43");
        expect(calls).toContain("closeIssue:43");
        expect(calls).not.toContain("closeIssue:42");
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(events.some(({ status }) => status === "failed")).toBeFalse();
    });

    test("passes the configured attempt budgets to the issue executor", async () => {
        const contexts: IssueExecutionContext[] = [];

        await workflow(
            {
                ...baseOptions,
                implementationAttempts: 4,
                reviewRounds: 6,
                verificationFixes: 2,
            },
            testRuntime([], [], { executionContexts: contexts }),
        );

        expect(contexts[0]).toMatchObject({
            implementationAttempts: 4,
            reviewRounds: 6,
            verificationFixes: 2,
        });
    });

    test("refreshes the selected issue before execution", async () => {
        const calls: string[] = [];
        const refreshedIssue = {
            ...firstIssue,
            body: "Current issue body",
            updatedAt: "2026-08-29T00:00:00.000Z",
            commentCount: 2,
            commentVersion: "2026-08-29T00:00:00.000Z",
        };
        const contexts: IssueExecutionContext[] = [];

        await workflow(
            { ...baseOptions },
            testRuntime(calls, [], {
                refreshedIssues: { 42: refreshedIssue },
                executionContexts: contexts,
            }),
        );

        expect(contexts[0]?.issue).toEqual(refreshedIssue);
        expect(calls.indexOf("refreshIssue:42")).toBeLessThan(
            calls.findIndex((call) => call.startsWith("executeIssue:42:")),
        );
    });

    test.each([
        {
            kind: IssueExecutionOutcomeKind.Completed,
            completion: "pushed-commit",
            commitSha: "abc",
        },
        {
            kind: IssueExecutionOutcomeKind.Completed,
            completion: "already-resolved",
            resolutionSummary: "The checkout already satisfies the issue.",
            evidence: ["targeted validation passed"],
        },
        { kind: IssueExecutionOutcomeKind.Skipped, reason: "no changes" },
    ] satisfies ReadonlyArray<IssueExecutionOutcome>)(
        "records the executor outcome",
        async (outcome) => {
            const calls: string[] = [];
            const states: RunState[] = [];
            const summary = await workflow(
                baseOptions,
                testRuntime(calls, states, { outcomes: [outcome] }),
            );
            expect(summary.outcomes).toEqual([{ issueNumber: 42, outcome }]);
            expect(summary.counts[outcome.kind]).toBe(1);
            expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        },
    );

    test("records a failed issue, restores its checkout, and reports the drained failure", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                baseOptions,
                testRuntime(calls, states, {
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.Failed,
                            message: "boom",
                        },
                    ],
                }),
            ),
        ).rejects.toThrow("Run drained with issue failures");
        expect(
            states.some(
                (state) =>
                    state.inFlight?.some(
                        ({ issueNumber }) => issueNumber === 42,
                    ) === true &&
                    state.queue.pending
                        .map(({ number }) => number)
                        .includes(42),
            ),
        ).toBeTrue();
        expect(calls).toContain("restoreCheckout");
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(states.at(-1)?.outcomes[0]).toMatchObject({
            issueNumber: 42,
            outcome: { kind: IssueExecutionOutcomeKind.Failed },
        });
    });

    test("continues independent issues after failure and reports partial failure after draining", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                {
                    ...baseOptions,
                },
                testRuntime(calls, states, {
                    issueLists: [[firstIssue, secondIssue]],
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.Failed,
                            message: "boom",
                        },
                        {
                            kind: IssueExecutionOutcomeKind.Completed,
                            completion: "pushed-commit",
                            commitSha: "second-commit",
                        },
                    ],
                }),
            ),
        ).rejects.toThrow("Run drained with issue failures");
        expect(
            calls.filter((call) => call.startsWith("executeIssue:")),
        ).toHaveLength(2);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(calls).toContain("restoreCheckout");
    });

    test("a transient fault freezes the issue, resumes its session by id and completes without a hand-off", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    {
                        failure: {
                            kind: "transient",
                            message: "You've hit your session limit",
                            resetHint: "3:10pm",
                            harnessSessionID: "claude-session-1",
                        },
                    },
                    { text: "done", harnessSessionID: "claude-session-1" },
                ],
            },
        });
        await workflow(baseOptions, {
            ...testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue]],
                    issueExecutor: sessionExecutor(calls),
                },
                events,
            ),
            harness: fake.service,
        });
        expect(fake.requests).toHaveLength(2);
        expect(fake.requests[1]).toMatchObject({
            resumeSessionID: "claude-session-1",
            prompt: CONTINUE_PROMPT,
        });
        expect(calls.filter((call) => call.startsWith("session:"))).toEqual([
            "session:42:ok",
        ]);
        expect(calls.some((call) => /hand-?off/i.test(call))).toBe(false);
        expect(stallEvents(events)).toMatchObject([
            { status: "started", details: { fault: "transient" } },
            { status: "succeeded", details: { fault: "transient" } },
        ]);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
    });

    test("a model fault waits for Resume, and each Resume probes the session once", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const control = makeRunControl();
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    { failure: { kind: "model", message: "Unknown model x" } },
                    { failure: { kind: "model", message: "Unknown model x" } },
                    { text: "done" },
                ],
            },
        });
        const run = workflow(baseOptions, {
            ...testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue]],
                    issueExecutor: sessionExecutor(calls),
                },
                events,
            ),
            harness: fake.service,
            runControl: control,
        });
        await waitUntil(() => stallEvents(events).length === 1);
        await settleTurns();
        expect(fake.requests).toHaveLength(1);
        control.resume();
        await waitUntil(() => fake.requests.length === 2);
        await settleTurns();
        await settleTurns();
        expect(stallEvents(events).map((event) => event.status)).toEqual([
            "started",
        ]);
        control.resume();
        await run;
        expect(fake.requests).toHaveLength(3);
        expect(stallEvents(events).map((event) => event.status)).toEqual([
            "started",
            "succeeded",
        ]);
        expect(calls.filter((call) => call.startsWith("session:"))).toEqual([
            "session:42:ok",
        ]);
    });

    test("a stalled run starts nothing new, and Stop ends the frozen issue interrupted", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const control = makeRunControl();
        const fake = makeFakeHarness({
            roles: {
                implementer: (request) =>
                    request.issue === 42
                        ? {
                              failure: {
                                  kind: "model",
                                  message: "Unknown model x",
                              },
                          }
                        : { text: "done" },
            },
        });
        const run = workflow(
            { ...baseOptions, concurrency: 2 },
            {
                ...testRuntime(
                    calls,
                    states,
                    {
                        issueLists: [
                            [
                                firstIssue,
                                secondIssue,
                                { ...firstIssue, number: 44 },
                            ],
                        ],
                        issueExecutor: sessionExecutor(calls),
                    },
                    events,
                ),
                harness: fake.service,
                runControl: control,
            },
        );
        await waitUntil(() => calls.includes("session:43:ok"));
        await waitUntil(() => stallEvents(events).length === 1);
        for (let turn = 0; turn < 5; turn += 1) await settleTurns();
        expect(calls.some((call) => call.includes(":44"))).toBe(false);
        control.stop();
        const summary = await run;
        expect(
            summary.outcomes.find(({ issueNumber }) => issueNumber === 42)
                ?.outcome.kind,
        ).toBe(IssueExecutionOutcomeKind.Interrupted);
        expect(calls.some((call) => call.includes(":44"))).toBe(false);
        expect(calls.some((call) => /hand-?off|closeIssue:42/.test(call))).toBe(
            false,
        );
        expect(stallEvents(events).map((event) => event.status)).toEqual([
            "started",
            "info",
        ]);
        expect(states.at(-1)?.runOutcome).toEqual({ kind: "stopped" });
        expect(runStateSchema.safeParse(states.at(-1)).success).toBe(true);
    });

    test("persists a recoverable closure stage when GitHub closure fails", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                baseOptions,
                testRuntime(calls, states, {
                    closeFailure: new RalphieError({
                        message: "close response lost",
                    }),
                }),
            ),
        ).rejects.toThrow("close response lost");
        expect(calls).toContain("closeIssue:42");
        expect(states.at(-1)?.inFlight).toMatchObject([
            { issueNumber: 42, stage: "issue-closure" },
        ]);
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toEqual([42]);
        expect(states.at(-1)?.checkout).toEqual({
            branch: "develop",
            head: "head-1",
        });
        expect(states.at(-1)?.outcomes).toHaveLength(1);
    });

    test("stops before other work when workspace removal fails", async () => {
        const calls: string[] = [];
        await expect(
            workflow(
                baseOptions,
                testRuntime(calls, [], {
                    removeFailure: new RalphieError({
                        message: "cleanup failed",
                    }),
                }),
            ),
        ).rejects.toThrow("cleanup failed");
        expect(calls).toEqual(["removeWorkspace:/tmp/ralphie/test-run"]);
    });

    test("stops when preflight authentication fails", async () => {
        const calls: string[] = [];
        await expect(
            workflow(
                baseOptions,
                testRuntime(calls, [], {
                    githubFailure: new RalphieError({
                        message: "not logged in",
                    }),
                }),
            ),
        ).rejects.toThrow("not logged in");
        expect(calls).toEqual([
            "removeWorkspace:/tmp/ralphie/test-run",
            "prepareWorkspace:/tmp/ralphie/test-run",
            "initializeGitHub",
        ]);
    });

    test.each([
        [
            "github",
            ["prepareWorkspace:/tmp/ralphie/test-run", "initializeGitHub"],
        ],
        [
            "repository",
            [
                "prepareWorkspace:/tmp/ralphie/test-run",
                "initializeGitHub",
                "verifyGitInstalled",
                "prepareRepository:owner/repo:develop:/tmp/ralphie/test-run",
            ],
        ],
        [
            "issues",
            [
                "prepareWorkspace:/tmp/ralphie/test-run",
                "initializeGitHub",
                "verifyGitInstalled",
                "prepareRepository:owner/repo:develop:/tmp/ralphie/test-run",
                "listIssues:owner/repo:bug:created:asc",
            ],
        ],
    ] as const)(
        "cancels after %s without starting later work",
        async (stage, expectedCalls) => {
            const calls: string[] = [];
            const states: RunState[] = [];
            const controller = new AbortController();
            await expect(
                workflow(
                    {
                        ...baseOptions,
                        signal: controller.signal,
                    },
                    testRuntime(calls, states, {
                        abortAt: stage,
                        abortController: controller,
                    }),
                ),
            ).rejects.toThrow("Run cancelled");
            expect(calls).toEqual([
                "removeWorkspace:/tmp/ralphie/test-run",
                ...expectedCalls,
            ]);
            expect(
                calls.filter(
                    (call) => call === "removeWorkspace:/tmp/ralphie/test-run",
                ),
            ).toHaveLength(1);
            expect(states).toHaveLength(0);
        },
    );

    test("cancels between issues, closes the server, saves state, and does not start the next issue", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const controller = new AbortController();
        const child = { ...firstIssue, number: 51, title: "Child" };
        await expect(
            workflow(
                {
                    ...baseOptions,
                    signal: controller.signal,
                },
                testRuntime(calls, states, {
                    issueLists: [[firstIssue, child]],
                    abortAt: "between",
                    abortController: controller,
                }),
            ),
        ).rejects.toThrow("Run cancelled");
        expect(
            calls.filter((call) => call.startsWith("executeIssue:")),
        ).toEqual([
            "executeIssue:42:/tmp/ralphie/test-run/issues/42:develop:claude",
        ]);
        expect(calls).not.toContain(
            "executeIssue:51:/tmp/ralphie/test-run/issues/51:develop:claude",
        );
        expect(states.at(-1)?.status).toBe(RunStateStatus.Interrupted);
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toEqual([51]);
    });

    test("an interrupt keeps the active worktree and saves the run as interrupted", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const controller = new AbortController();
        await expect(
            workflow(
                { ...baseOptions, signal: controller.signal },
                testRuntime(calls, states, { abortOnExecute: controller }),
            ),
        ).rejects.toThrow("Run cancelled");
        expect(states.at(-1)?.status).toBe(RunStateStatus.Interrupted);
        expect(states.at(-1)?.runOutcome).toBeUndefined();
        expect(states.at(-1)?.inFlight).toMatchObject([
            { issueNumber: 42, stage: "issue-execution" },
        ]);
        expect(calls).not.toContain("restoreCheckout");
        // Only the workspace the run started with is removed; the interrupt keeps it.
        expect(
            calls.filter(
                (call) => call === "removeWorkspace:/tmp/ralphie/test-run",
            ),
        ).toHaveLength(1);
    });

    test("fails before side effects when already cancelled", async () => {
        const calls: string[] = [];
        const controller = new AbortController();
        controller.abort();
        await expect(
            workflow(
                { ...baseOptions, signal: controller.signal },
                testRuntime(calls, []),
            ),
        ).rejects.toThrow("Run cancelled");
        expect(calls).toEqual([]);
    });

    test("fails closed when live issue refresh fails", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                { ...baseOptions },
                testRuntime(calls, states, {
                    refreshFailure: new RalphieError({
                        message: "refresh failed",
                    }),
                }),
            ),
        ).rejects.toThrow("refresh failed");

        expect(
            calls.indexOf("listIssues:owner/repo:bug:created:asc"),
        ).toBeLessThan(calls.indexOf("refreshIssue:42"));
        expectNoIssueWork(calls);
        // A failure stops the run mid-way, so it stays resumable, like an interrupt.
        expect(states.at(-1)).toMatchObject({
            status: RunStateStatus.Interrupted,
            queue: { processedCount: 0 },
        });
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toEqual([42]);
    });

    test("reports the discovered queue and each skipped issue to progress subscribers", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        await workflow(
            baseOptions,
            testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue, secondIssue]],
                    refreshIssues: [
                        { ...firstIssue, state: "closed" },
                        secondIssue,
                    ],
                },
                events,
            ),
        );

        const queueReady = events.find(
            ({ stage, status }) => stage === "issue-queue" && status === "info",
        );
        expect(queueReady).toMatchObject({
            message: "Issue queue ready with 2 issues.",
            details: {
                issues: [
                    { number: 42, title: "Test issue" },
                    { number: 43, title: "Second test issue" },
                ],
            },
        });
        const skipped = events.find(
            ({ stage, status }) =>
                stage === "issue-queue" && status === "skipped",
        );
        expect(skipped).toMatchObject({
            issue: { number: 42, title: "Test issue" },
            message:
                "Live reconciliation found that the issue is no longer open.",
        });
    });

    test("hands the harness and the resolved role assignments to the executor and the run state", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const contexts: IssueExecutionContext[] = [];
        const roles = resolveRoleAssignments({
            harnesses: { claude: { model: "opus", effort: "high" } },
            roles: {
                reviewer: { harness: "claude", model: "sonnet" },
            },
        });
        await workflow(
            { ...baseOptions, roles },
            testRuntime(calls, states, { executionContexts: contexts }),
        );

        expect(contexts).toHaveLength(1);
        expect(contexts[0]?.agent.roles).toEqual(roles);
        expect(contexts[0]?.agent.roles["spec-reviewer"]).toEqual({
            harness: "claude",
            approval: "safe",
            model: "sonnet",
            effort: "high",
        });
        expect(states.at(-1)?.roles).toEqual(roles);
    });

    test("reports the role assignments when the run starts", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        await workflow(baseOptions, testRuntime(calls, states, {}, events));

        const started = events.find(
            ({ stage, status }) => stage === "run" && status === "info",
        );
        expect(started?.details?.roles).toEqual(baseOptions.roles);
    });

    test.each([
        {
            name: "closed",
            ineligible: { ...firstIssue, state: "closed" as const },
            reason: "Live reconciliation found that the issue is no longer open.",
        },
        {
            name: "missing required labels",
            ineligible: { ...firstIssue, labels: ["ready"] },
            reason: "Live reconciliation found that the issue no longer has every required label.",
        },
    ])(
        "skips $name live issues, persists the reason, and continues",
        async ({ ineligible, reason }) => {
            const calls: string[] = [];
            const states: RunState[] = [];
            const skippedOutcome = {
                kind: IssueExecutionOutcomeKind.Skipped,
                reason,
            } as const;
            const summary = await workflow(
                baseOptions,
                testRuntime(calls, states, {
                    issueLists: [[firstIssue, secondIssue]],
                    refreshIssues: [ineligible, secondIssue],
                }),
            );

            expect(summary.outcomes).toEqual([
                { issueNumber: 42, outcome: skippedOutcome },
                {
                    issueNumber: 43,
                    outcome: expect.objectContaining({
                        kind: IssueExecutionOutcomeKind.Completed,
                    }),
                },
            ]);
            expect(summary.counts.skipped).toBe(1);
            expect(calls).not.toContainEqual(
                expect.stringContaining("executeIssue:42"),
            );
            expect(calls).not.toContain("closeIssue:42");
            expect(calls).toContainEqual(
                expect.stringContaining("executeIssue:43"),
            );
            expect(calls.indexOf("refreshIssue:42")).toBeLessThan(
                calls.indexOf("refreshIssue:43"),
            );
            expect(calls.indexOf("refreshIssue:43")).toBeLessThan(
                calls.findIndex((call) => call.startsWith("executeIssue:43")),
            );
            const skippedState = states.find(({ outcomes }) =>
                outcomes.some(
                    ({ issueNumber, outcome }) =>
                        issueNumber === 42 &&
                        outcome.kind === IssueExecutionOutcomeKind.Skipped,
                ),
            );
            expect(skippedState?.outcomes[0]).toEqual({
                issueNumber: 42,
                outcome: skippedOutcome,
            });
            expect(
                skippedState?.queue.pending.map(({ number }) => number),
            ).not.toContain(42);
            expect(states.at(-1)).toMatchObject({
                status: RunStateStatus.Complete,
                queue: {
                    pending: [],
                    completedIssueNumbers: [42, 43],
                    processedCount: 1,
                },
            });
        },
    );

    test.each([
        {
            name: "closed",
            ineligible: { ...firstIssue, state: "closed" as const },
            reason: "Live reconciliation found that the issue is no longer open.",
        },
        {
            name: "missing its configured label",
            ineligible: { ...firstIssue, labels: ["ready"] },
            reason: "Live reconciliation found that the issue no longer has every required label.",
        },
    ])(
        "does no issue or mutation work when the live snapshot is $name",
        async ({ ineligible, reason }) => {
            const calls: string[] = [];
            const states: RunState[] = [];
            const summary = await workflow(
                { ...baseOptions },
                testRuntime(calls, states, {
                    issueLists: [[firstIssue]],
                    refreshIssues: [ineligible],
                }),
            );

            expect(summary.outcomes).toEqual([
                {
                    issueNumber: 42,
                    outcome: {
                        kind: IssueExecutionOutcomeKind.Skipped,
                        reason,
                    },
                },
            ]);
            expectNoIssueWork(calls);
            const completedState = states.at(-1);
            expect(completedState).toMatchObject({
                status: RunStateStatus.Complete,
                queue: {
                    pending: [],
                    completedIssueNumbers: [42],
                    processedCount: 0,
                },
            });
            expect(completedState?.inFlight).toBeUndefined();
            if (completedState === undefined)
                throw new Error("Missing completed state");
        },
    );

    test.each([
        "Human-managed tracking issue",
        '<!-- ralphie:decomposition original="legacy" -->',
    ])("never works native tracking issues with body %s", async (body) => {
        const calls: string[] = [];
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[{ ...firstIssue, body, subIssueCount: 1 }]],
            }),
        );
        expectNoIssueWork(calls);
        expect(summary.outcomes).toEqual([]);
    });

    test("skips an issue that gains native sub-issues before execution", async () => {
        const calls: string[] = [];
        await workflow(
            baseOptions,
            testRuntime(calls, [], {
                refreshedIssues: { 42: { ...firstIssue, subIssueCount: 1 } },
            }),
        );
        expectNoIssueWork(calls);
    });

    test("legacy child markers do not turn an issue without native sub-issues into tracking work", async () => {
        const calls: string[] = [];
        await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [
                    [
                        firstIssue,
                        {
                            ...secondIssue,
                            body: '<!-- ralphie:decomposition root=42 parent=42 key="a" depth=1 -->',
                        },
                    ],
                ],
            }),
        );
        expect(calls.some((call) => call.startsWith("executeIssue:42:"))).toBe(
            true,
        );
    });

    test("leaves a tracking parent open and untouched when its sub-issues closed earlier", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const decomposedParent: GitHubIssue = {
            ...firstIssue,
            number: 43,
            title: "Decomposed parent",
            body: "Decomposed work.",
            subIssueCount: 2,
        };
        const closedChild: GitHubIssue = {
            ...secondIssue,
            number: 101,
            state: "closed",
            body: '<!-- ralphie:decomposition root=43 parent=43 key="storage" depth=1 -->',
        };
        const summary = await workflow(
            { ...baseOptions },
            testRuntime(calls, states, {
                issueLists: [[decomposedParent]],
                parentSubIssues: [closedChild],
            }),
        );
        expect(summary.outcomes).toEqual([]);
        expect(calls).not.toContain("closeIssue:43");
        expect(calls).not.toContain("commentIssue:43");
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
    });

    test("keeps a decomposed parent open while its sub-issues are open", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const decomposedParent: GitHubIssue = {
            ...firstIssue,
            number: 43,
            title: "Decomposed parent",
            body: "Decomposed work.",
            subIssueCount: 2,
        };
        const openChild: GitHubIssue = {
            ...secondIssue,
            number: 101,
            body: '<!-- ralphie:decomposition root=43 parent=43 key="storage" depth=1 -->',
        };
        await workflow(
            { ...baseOptions },
            testRuntime(calls, states, {
                issueLists: [[decomposedParent]],
                parentSubIssues: [openChild],
            }),
        );
        expect(calls).not.toContain("closeIssue:43");
    });
});
describe("workflow native blockers", () => {
    const executedNumbers = (calls: ReadonlyArray<string>) =>
        calls
            .filter((call) => call.startsWith("executeIssue:"))
            .map((call) => Number(call.split(":")[1]));

    test("honours a manually linked blocker outside the intake filters", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const blocker = { ...secondIssue, labels: [] };
        const summary = await workflow(
            baseOptions,
            testRuntime(
                calls,
                states,
                {
                    blockers: { 42: [blocker] },
                },
                events,
            ),
        );
        expect(executedNumbers(calls)).toEqual([]);
        expect(summary.outcomes).toEqual([
            {
                issueNumber: 42,
                outcome: {
                    kind: IssueExecutionOutcomeKind.Skipped,
                    reason: "Blocked by open issue #43.",
                },
            },
        ]);
        expect(calls).not.toContain("closeIssue:42");
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toEqual([42]);
        expect(states.at(-1)?.queue.processedCount).toBe(0);
        expect(events).toContainEqual(
            expect.objectContaining({
                stage: "issue-queue",
                status: "skipped",
                message: "Blocked by open issue #43.",
            }),
        );
    });

    test("ignores a generated body dependency without a native link", async () => {
        const calls: string[] = [];
        await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [
                    [
                        {
                            ...firstIssue,
                            body: '<!-- ralphie:decomposition root=7 parent=7 key="a" depth=1 -->\n\n## Blocked by\n\n- #43',
                        },
                        secondIssue,
                    ],
                ],
            }),
        );
        expect(executedNumbers(calls)).toEqual([42, 43]);
    });

    test("only closed blockers release dependents, including closed tracking issues", async () => {
        const calls: string[] = [];
        await workflow(
            baseOptions,
            testRuntime(calls, [], {
                blockers: {
                    42: [{ ...secondIssue, state: "closed", subIssueCount: 3 }],
                },
            }),
        );
        expect(executedNumbers(calls)).toEqual([42]);
    });

    test("waits on a tracking issue's open children without changing the dependent", async () => {
        const calls: string[] = [];
        const tracking = { ...secondIssue, subIssueCount: 1 };
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, tracking]],
                blockers: { 42: [tracking] },
                parentSubIssues: [
                    {
                        ...secondIssue,
                        number: 99,
                        url: "https://github.com/owner/repo/issues/99",
                    },
                ],
            }),
        );
        expect(executedNumbers(calls)).toEqual([]);
        expect(summary.outcomes[0]?.outcome).toEqual({
            kind: IssueExecutionOutcomeKind.Skipped,
            reason: "Blocked by open issue #99.",
        });
        expect(calls).not.toContain("closeIssue:42");
        expect(calls).not.toContain("commentIssue:42");
    });

    test("a tracking issue releases dependents after its children close", async () => {
        const calls: string[] = [];
        const tracking = { ...secondIssue, subIssueCount: 1 };
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, tracking]],
                blockers: { 42: [tracking] },
                parentSubIssues: [
                    { ...firstIssue, number: 99, state: "closed" },
                ],
            }),
        );
        expect(executedNumbers(calls)).toEqual([42]);
        expect(summary.counts.skipped).toBe(0);
        expect(calls).not.toContain("closeIssue:43");
    });

    test("keeps cross-repository blockers distinct from completed local issues", async () => {
        const calls: string[] = [];
        const other = {
            ...firstIssue,
            url: "https://github.com/other/repo/issues/42",
        };
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, secondIssue]],
                blockers: { 43: [other] },
            }),
        );
        expect(executedNumbers(calls)).toEqual([42]);
        expect(summary.outcomes[1]?.outcome).toEqual({
            kind: IssueExecutionOutcomeKind.Skipped,
            reason: "Blocked by open issue https://github.com/other/repo/issues/42.",
        });
    });

    test("a ready PR awaits merge without closing its issue or releasing dependents", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const outcome = {
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            pullRequestNumber: 123,
            pullRequestUrl: "https://github.com/owner/repo/pull/123",
            commitSha: "abc123",
            reviewCount: 2,
        } as const;
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, states, {
                issueLists: [[secondIssue, firstIssue]],
                blockers: { 43: [firstIssue] },
                outcomes: [outcome],
            }),
        );
        expect(executedNumbers(calls)).toEqual([42]);
        expect(calls.some((call) => call.startsWith("close:"))).toBe(false);
        expect(summary.counts[IssueExecutionOutcomeKind.AwaitingMerge]).toBe(1);
        expect(summary.outcomes).toContainEqual({ issueNumber: 42, outcome });
        expect(
            states.at(-1)?.queue.pending.map((entry) => entry.number),
        ).toContain(43);
        expect(runStateSchema.parse(states.at(-1)).outcomes).toContainEqual({
            issueNumber: 42,
            outcome,
        });
    });

    test("reconsiders a dependent after its native blocker completes", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await workflow(
            baseOptions,
            testRuntime(calls, states, {
                issueLists: [[secondIssue, firstIssue]],
                blockers: { 43: [firstIssue] },
            }),
        );
        expect(executedNumbers(calls)).toEqual([42, 43]);
        expect(states.at(-1)?.queue.pending).toEqual([]);
        expect(states.at(-1)?.queue.processedCount).toBe(2);
    });

    test("notices an external blocker closing during independent work and rechecks before execution", async () => {
        const calls: string[] = [];
        const reads: number[] = [];
        let closed = false;
        await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, secondIssue]],
                listBlockedBy: async (_repo, number) => {
                    reads.push(number);
                    return number === 42
                        ? [
                              {
                                  ...secondIssue,
                                  number: 99,
                                  url: "https://github.com/other/repo/issues/99",
                                  state: closed ? "closed" : "open",
                              },
                          ]
                        : [];
                },
                executeGate: async () => {
                    closed = true;
                },
            }),
        );
        expect(executedNumbers(calls)).toEqual([43, 42]);
        expect(reads).toEqual([42, 43, 42, 42]);
    });

    test("honours a native blocker added during earlier work", async () => {
        const calls: string[] = [];
        let added = false;
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, secondIssue]],
                executeGate: async () => {
                    added = true;
                },
                listBlockedBy: async (_repo, number) =>
                    number === 43 && added
                        ? [
                              {
                                  ...firstIssue,
                                  number: 99,
                                  url: "https://github.com/owner/repo/issues/99",
                              },
                          ]
                        : [],
            }),
        );
        expect(executedNumbers(calls)).toEqual([42]);
        expect(summary.counts.skipped).toBe(1);
    });

    test("reports unreadable native links and continues independent work", async () => {
        const calls: string[] = [];
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, secondIssue]],
                listBlockedBy: async (_repo, number) => {
                    if (number === 42)
                        throw new Error("403: missing permission");
                    return [];
                },
            }),
        );
        expect(executedNumbers(calls)).toEqual([43]);
        expect(summary.counts.failed).toBe(0);
        expect(
            summary.outcomes.find(({ issueNumber }) => issueNumber === 42)
                ?.outcome,
        ).toEqual({
            kind: IssueExecutionOutcomeKind.Skipped,
            reason: "Cannot read native blockers for #42: 403: missing permission",
        });
    });

    test("does not assume an unknown blocker state is closed", async () => {
        const calls: string[] = [];
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                blockers: { 42: [{ ...secondIssue, state: undefined }] },
            }),
        );
        expect(executedNumbers(calls)).toEqual([]);
        expect(summary.counts.skipped).toBe(1);
        expect(summary.outcomes[0]?.outcome).toEqual({
            kind: IssueExecutionOutcomeKind.Skipped,
            reason: "Cannot determine native blocker states: https://github.com/owner/repo/issues/43.",
        });
    });

    test("reports each member of a dependency cycle and finishes without polling", async () => {
        const calls: string[] = [];
        const reads: number[] = [];
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[firstIssue, secondIssue]],
                listBlockedBy: async (_repo, number) => {
                    reads.push(number);
                    return [number === 42 ? secondIssue : firstIssue];
                },
            }),
        );
        expect(executedNumbers(calls)).toEqual([]);
        expect(reads).toEqual([42, 43]);
        expect(summary.counts.skipped).toBe(2);
        expect(summary.outcomes.map(({ outcome }) => outcome)).toEqual([
            {
                kind: IssueExecutionOutcomeKind.Skipped,
                reason: "Blocked by open issue #43.",
            },
            {
                kind: IssueExecutionOutcomeKind.Skipped,
                reason: "Blocked by open issue #42.",
            },
        ]);
    });

    test("skipping an open issue that lost its label does not release its dependent", async () => {
        const calls: string[] = [];
        const summary = await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[secondIssue, firstIssue]],
                refreshedIssues: { 42: { ...firstIssue, labels: [] } },
                blockers: { 43: [firstIssue] },
            }),
        );
        expect(executedNumbers(calls)).toEqual([]);
        expect(summary.counts.skipped).toBe(2);
        expect(
            summary.outcomes.find(({ issueNumber }) => issueNumber === 43)
                ?.outcome,
        ).toEqual({
            kind: IssueExecutionOutcomeKind.Skipped,
            reason: "Blocked by open issue #42.",
        });
    });

    test("cancels during a dependency read without turning cancellation into a skip", async () => {
        const controller = new AbortController();
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                { ...baseOptions, signal: controller.signal },
                testRuntime(calls, states, {
                    listBlockedBy: async () => {
                        controller.abort();
                        throw new Error("Interrupted");
                    },
                }),
            ),
        ).rejects.toThrow("Run cancelled");
        expect(executedNumbers(calls)).toEqual([]);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Interrupted);
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toEqual([42]);
        expect(states.at(-1)?.queue.processedCount).toBe(0);
    });
});

describe("workflow AFK triage", () => {
    const stateLabels = {
        "needs-triage": "needs-triage",
        "needs-info": "needs-info",
        "ready-for-agent": "ready-for-agent",
        "ready-for-human": "ready-for-human",
        wontfix: "wontfix",
    } as const;
    const triageOptions = { labels: stateLabels, requireLabels: [] } as const;
    const readyIssue: GitHubIssue = { ...firstIssue, labels: ["bug"] };
    const candidate = (number: number, labels: string[]): GitHubIssue => ({
        ...firstIssue,
        number,
        title: `Candidate ${number}`,
        labels,
    });

    type TriageCall = { readonly issue: number; readonly bucket: string };

    const scriptedTriage = (
        results: Readonly<Record<number, TriageResult>>,
        seen: TriageCall[] = [],
    ): TriageService => ({
        triage: async ({ context, bucket }) => {
            seen.push({ issue: context.issue.number, bucket });
            const result = results[context.issue.number];
            if (result === undefined) throw new Error("unscripted triage");
            return result;
        },
    });

    const brief = "## Agent Brief\n\n**Summary:** Do the thing.";

    test("does not triage unless it is enabled", async () => {
        const calls: string[] = [];
        await workflow(
            baseOptions,
            testRuntime(calls, [], {
                issueLists: [[readyIssue, candidate(50, [])]],
            }),
        );

        expect(calls.filter((call) => call.startsWith("listIssues"))).toEqual([
            "listIssues:owner/repo:bug:created:asc",
        ]);
    });

    test("triages only the three buckets", async () => {
        const seen: TriageCall[] = [];
        const notes = {
            id: 1,
            author: "ralphie",
            body: "> *This was generated by AI during triage.*\n\n## Triage Notes",
            updatedAt: "2026-08-28T00:00:00.000Z",
        };
        const reply = {
            id: 2,
            author: "reporter",
            body: "More detail.",
            updatedAt: "2026-08-28T00:00:00.000Z",
        };
        const waiting = {
            ...candidate(53, ["needs-info"]),
            author: "reporter",
            comments: [notes],
        };
        const answered = {
            ...candidate(54, ["needs-info"]),
            author: "reporter",
            comments: [notes, reply],
        };
        const handOff = {
            kind: "hand-off",
            reason: HandOffReason.NeedsHumanJudgment,
            summary: "A design call.",
            evidence: [],
            questions: ["Decide."],
        } as const;
        await workflow(
            { ...baseOptions, triage: triageOptions },
            testRuntime([], [], {
                issueLists: [
                    [],
                    [
                        candidate(49, ["bug", "ready-for-agent"]),
                        candidate(50, []),
                        candidate(51, ["needs-triage"]),
                        candidate(52, ["ready-for-human"]),
                        waiting,
                        answered,
                        candidate(55, ["wontfix"]),
                    ],
                ],
                triageService: scriptedTriage(
                    { 50: handOff, 51: handOff, 54: handOff },
                    seen,
                ),
            }),
        );

        expect(seen).toEqual([
            { issue: 50, bucket: "unlabelled" },
            { issue: 51, bucket: "needs-triage" },
            { issue: 54, bucket: "needs-info-reply" },
        ]);
    });

    test("lists triage candidates with only the required labels", async () => {
        const calls: string[] = [];
        await workflow(
            {
                ...baseOptions,
                triage: { ...triageOptions, requireLabels: ["backend"] },
            },
            testRuntime(calls, [], { issueLists: [[]] }),
        );

        expect(calls.filter((call) => call.startsWith("listIssues"))).toEqual([
            "listIssues:owner/repo:bug:created:asc",
            "listIssues:owner/repo:backend:created:asc",
        ]);
    });

    test("a promoted issue gets its brief and is implemented in the same run", async () => {
        const calls: string[] = [];
        const promotions: Array<{
            readonly issue: number;
            readonly input: GitHubHandOffInput;
        }> = [];
        const promoted = candidate(50, ["bug", "ready-for-agent"]);
        const summary = await workflow(
            { ...baseOptions, triage: triageOptions },
            testRuntime(calls, [], {
                issueLists: [[], [candidate(50, [])], [promoted]],
                refreshedIssues: { 50: promoted },
                triageService: scriptedTriage({
                    50: { kind: "promote", brief },
                }),
                githubTriage: {
                    promote: async (_repo, issue, input) => {
                        calls.push(`promote:${issue}`);
                        promotions.push({ issue, input });
                        return { comment: "created" };
                    },
                    explainImplemented: async () => ({ comment: "created" }),
                },
            }),
        );

        expect(promotions).toHaveLength(1);
        const input = promotions[0]!.input;
        expect(
            input.body.startsWith(
                "> *This was generated by AI during triage.*\n\n## Agent Brief",
            ),
        ).toBe(true);
        expect(input.label).toBe("ready-for-agent");
        expect(input.replaceLabels).toEqual(Object.values(stateLabels));
        expectCallOrder(calls, [
            "promote:50",
            "executeIssue:50:/tmp/ralphie/test-run/issues/50:develop:claude",
            "closeIssue:50",
        ]);
        expect(summary.counts.completed).toBe(1);
    });

    test("hand-offs go to the matching state label and are recorded", async () => {
        const handOffs: GitHubHandOffInput[] = [];
        const summary = await workflow(
            { ...baseOptions, triage: triageOptions },
            testRuntime([], [], {
                issueLists: [[], [candidate(50, []), candidate(51, [])]],
                triageService: scriptedTriage({
                    50: {
                        kind: "hand-off",
                        reason: HandOffReason.MissingInformation,
                        summary: "Unclear.",
                        evidence: ["src/a.ts"],
                        questions: ["Which version?"],
                    },
                    51: {
                        kind: "hand-off",
                        reason: HandOffReason.NeedsHumanJudgment,
                        summary: "A design call.",
                        evidence: [],
                        questions: ["Decide."],
                    },
                }),
                handOffService: {
                    handOff: async (_repo, _issue, input) => {
                        handOffs.push(input);
                        return { comment: "created", commentId: 1 };
                    },
                },
            }),
        );

        expect(handOffs.map(({ label }) => label)).toEqual([
            "needs-info",
            "ready-for-human",
        ]);
        expect(handOffs[0]?.body).toContain("## Triage Notes");
        expect(
            handOffs.every(({ label }) => label !== stateLabels.wontfix),
        ).toBe(true);
        expect(summary.counts["hand-off"]).toBe(2);
    });

    test("an already implemented issue is explained and closed as completed", async () => {
        const calls: string[] = [];
        const comments: string[] = [];
        const summary = await workflow(
            { ...baseOptions, triage: triageOptions },
            testRuntime(calls, [], {
                issueLists: [[], [candidate(50, [])]],
                triageService: scriptedTriage({
                    50: {
                        kind: "already-implemented",
                        summary: "It lives in src/thing.ts.",
                        evidence: ["src/thing.ts"],
                    },
                }),
                githubTriage: {
                    promote: async () => ({ comment: "created" }),
                    explainImplemented: async (_repo, issue, body) => {
                        calls.push(`explain:${issue}`);
                        comments.push(body);
                        return { comment: "created" };
                    },
                },
            }),
        );

        expectCallOrder(calls, ["explain:50", "closeIssue:50"]);
        expect(
            comments[0]?.startsWith(
                "> *This was generated by AI during triage.*",
            ),
        ).toBe(true);
        expect(comments[0]).toContain("src/thing.ts");
        expect(summary.counts.completed).toBe(1);
        expect(summary.outcomes[0]?.outcome).toMatchObject({
            completion: "already-resolved",
        });
    });

    test("human merge policy leaves an already implemented triage issue open", async () => {
        const calls: string[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const summary = await workflow(
            { ...baseOptions, merge: "human", triage: triageOptions },
            testRuntime(calls, [], {
                issueLists: [[], [candidate(50, [])]],
                triageService: scriptedTriage({
                    50: {
                        kind: "already-implemented",
                        summary: "Already present.",
                        evidence: ["src/thing.ts"],
                    },
                }),
                handOffService: {
                    handOff: async (_repo, _issue, input) => {
                        handOffs.push(input);
                        return { comment: "created", commentId: 1 };
                    },
                },
            }),
        );
        expect(calls).not.toContain("closeIssue:50");
        expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
        expect(handOffs[0]?.body).toContain("already_resolved");
        expect(handOffs[0]?.body).toContain("src/thing.ts");
    });

    test("an invalid triage model stops before promoting or executing issues", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        let sessions = 0;
        await expect(
            workflow(
                { ...baseOptions, triage: triageOptions },
                testRuntime(calls, states, {
                    issueLists: [
                        [readyIssue],
                        [candidate(50, []), candidate(51, [])],
                    ],
                    triageService: {
                        triage: async () => {
                            sessions += 1;
                            throw sessionFailure("triager", {
                                kind: "model",
                                message: "Unknown model no-such-model",
                            });
                        },
                    },
                }),
            ),
        ).rejects.toThrow("Unknown model no-such-model");
        expect(sessions).toBe(1);
        expect(
            calls.some((call) =>
                /executeIssue:|handOff|close|label/i.test(call),
            ),
        ).toBe(false);
    });

    test("a triager that cannot read the checkout stops before promoting or executing issues", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                { ...baseOptions, triage: triageOptions },
                testRuntime(calls, states, {
                    issueLists: [
                        [readyIssue],
                        [candidate(50, []), candidate(51, [])],
                    ],
                    triageService: {
                        triage: async () => {
                            throw sessionFailure("triager", {
                                kind: "checkout_unreadable",
                                message:
                                    "the session could not read the checkout",
                            });
                        },
                    },
                }),
            ),
        ).rejects.toThrow("could not read the checkout");
        expect(
            calls.some((call) =>
                /executeIssue:|handOff|close|label/i.test(call),
            ),
        ).toBe(false);
    });

    test("a failed triage session fails that issue and the run continues", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await expect(
            workflow(
                { ...baseOptions, triage: triageOptions },
                testRuntime(calls, states, {
                    issueLists: [[readyIssue], [candidate(50, [])]],
                    triageService: {
                        triage: async () => {
                            throw new RalphieError({
                                message: "model is down",
                            });
                        },
                    },
                }),
            ),
        ).rejects.toThrow("Run drained with issue failures");

        expect(calls.some((call) => call.startsWith("executeIssue:42"))).toBe(
            true,
        );
        expect(
            states
                .at(-1)
                ?.outcomes.find(({ issueNumber }) => issueNumber === 50)
                ?.outcome,
        ).toMatchObject({ kind: "failed" });
    });
});

describe("existing pull request delivery", () => {
    test("a ready pull request is awaiting merge without running a session or closing its issue", async () => {
        const calls: string[] = [];
        const runtime = testRuntime(calls, []);
        const summary = await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: {
                lookupByBranch: async () => ({
                    number: 12,
                    url: "https://github.com/owner/repo/pull/12",
                    nodeId: "PR12",
                    state: "open",
                    draft: false,
                    headSha: "abc",
                }),
            },
        });
        expect(summary.counts[IssueExecutionOutcomeKind.AwaitingMerge]).toBe(1);
        expect(
            calls.some(
                (call) =>
                    call.startsWith("executeIssue:") ||
                    call.startsWith("closeIssue:"),
            ),
        ).toBe(false);
    });
});

for (const previous of ["merged", "closed", "draft"] as const) {
    test(`an earlier ${previous} pull request is reconciled without reimplementation`, async () => {
        const calls: string[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const runtime = testRuntime(calls, [], {
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        });
        const summary = await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: {
                lookupByBranch: async () => ({
                    number: 12,
                    url: "https://github.com/owner/repo/pull/12",
                    nodeId: "PR12",
                    state: previous === "draft" ? "open" : previous,
                    draft: previous === "draft",
                    headSha: "abc",
                }),
            },
        });
        expect(calls.some((call) => call.startsWith("executeIssue:"))).toBe(
            false,
        );
        if (previous === "merged") {
            expect(calls).toContain("closeIssue:42");
            expect(summary.counts.completed).toBe(1);
        } else {
            expect(calls).not.toContain("closeIssue:42");
            expect(handOffs[0]?.label).toBe("ready-for-human");
            expect(handOffs[0]?.body).toContain(
                "https://github.com/owner/repo/pull/12",
            );
        }
    });
}

describe("orphaned draft adoption (ADR-0009)", () => {
    const draft = {
        number: 12,
        url: "https://github.com/owner/repo/pull/12",
        nodeId: "PR12",
        state: "open" as const,
        draft: true,
        headSha: "old",
    };
    const delivery = (
        commits: Array<{ sha: string; parents: number; message: string }>,
    ) => ({
        head: "e".repeat(40),
        fixedPoint: "f".repeat(40),
        commits,
    });
    const ralphieRun = (sha: string) => ({
        sha,
        parents: 1,
        message: "Candidate\n\nRalphie-Run: earlier-run",
    });

    test("an open draft whose commits are all Ralphie's is adopted and its head is reviewed", async () => {
        const calls: string[] = [];
        const contexts: IssueExecutionContext[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const runtime = testRuntime(calls, [], {
            executionContexts: contexts,
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        });
        const summary = await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: { lookupByBranch: async () => draft },
            gitDeliveryBranches: {
                prepare: async () => "unused",
                attach: async () => {},
                inspect: async () =>
                    delivery([
                        ralphieRun("1".repeat(40)),
                        ralphieRun("2".repeat(40)),
                    ]),
            },
        });
        expect(handOffs).toEqual([]);
        expect(calls.some((call) => call.startsWith("executeIssue:42"))).toBe(
            true,
        );
        expect(contexts[0]?.adoption).toEqual({
            pullRequest: {
                number: 12,
                url: "https://github.com/owner/repo/pull/12",
                nodeId: "PR12",
            },
            head: "e".repeat(40),
            fixedPoint: "f".repeat(40),
        });
        expect(summary.counts[IssueExecutionOutcomeKind.Completed]).toBe(1);
    });

    test("a draft with a commit Ralphie did not write is handed off with the draft linked, unexecuted", async () => {
        const calls: string[] = [];
        const contexts: IssueExecutionContext[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const runtime = testRuntime(calls, [], {
            executionContexts: contexts,
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        });
        await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: { lookupByBranch: async () => draft },
            gitDeliveryBranches: {
                prepare: async () => "unused",
                attach: async () => {},
                inspect: async () =>
                    delivery([
                        ralphieRun("1".repeat(40)),
                        {
                            sha: "h".repeat(40),
                            parents: 1,
                            message: "Hand edit",
                        },
                    ]),
            },
        });
        expect(calls.some((call) => call.startsWith("executeIssue:"))).toBe(
            false,
        );
        expect(contexts).toEqual([]);
        expect(handOffs[0]?.label).toBe("ready-for-human");
        expect(handOffs[0]?.body).toContain(draft.url);
    });

    test("a draft with no readable delivery branch is handed off rather than adopted", async () => {
        const calls: string[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const runtime = testRuntime(calls, [], {
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        });
        await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: { lookupByBranch: async () => draft },
            gitDeliveryBranches: {
                prepare: async () => "unused",
                attach: async () => {},
                inspect: async () => undefined,
            },
        });
        expect(calls.some((call) => call.startsWith("executeIssue:"))).toBe(
            false,
        );
        expect(handOffs[0]?.body).toContain(draft.url);
    });
});

describe("pushed branch without its draft (ADR-0009)", () => {
    const ralphieRun = (sha: string) => ({
        sha,
        parents: 1,
        message: "Candidate\n\nRalphie-Run: earlier-run",
    });

    test("a Ralphie-only branch with no draft is adopted without a pull request", async () => {
        const calls: string[] = [];
        const contexts: IssueExecutionContext[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const runtime = testRuntime(calls, [], {
            executionContexts: contexts,
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        });
        await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: { lookupByBranch: async () => undefined },
            gitDeliveryBranches: {
                prepare: async () => "unused",
                attach: async () => {},
                inspect: async () => ({
                    head: "e".repeat(40),
                    fixedPoint: "f".repeat(40),
                    commits: [ralphieRun("1".repeat(40))],
                }),
            },
        });
        expect(handOffs).toEqual([]);
        expect(contexts[0]?.adoption).toEqual({
            head: "e".repeat(40),
            fixedPoint: "f".repeat(40),
        });
        expect(calls.some((call) => call.startsWith("executeIssue:42"))).toBe(
            true,
        );
    });

    test("a branch with commits Ralphie did not write and no draft is handed off, linking the branch", async () => {
        const calls: string[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        const runtime = testRuntime(calls, [], {
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        });
        await workflow(baseOptions, {
            ...runtime,
            githubPullRequests: { lookupByBranch: async () => undefined },
            gitDeliveryBranches: {
                prepare: async () => "unused",
                attach: async () => {},
                inspect: async () => ({
                    head: "e".repeat(40),
                    fixedPoint: "f".repeat(40),
                    commits: [
                        {
                            sha: "h".repeat(40),
                            parents: 1,
                            message: "Hand edit",
                        },
                    ],
                }),
            },
        });
        expect(calls.some((call) => call.startsWith("executeIssue:"))).toBe(
            false,
        );
        expect(handOffs[0]?.label).toBe("ready-for-human");
        expect(handOffs[0]?.body).toContain(
            "https://github.com/owner/repo/tree/ralphie/issue-42",
        );
    });
});

test("human merge policy hands verified no-change resolution to a human with its evidence", async () => {
    const calls: string[] = [];
    const handOffs: GitHubHandOffInput[] = [];
    const summary = await workflow(
        { ...baseOptions, merge: "human" },
        testRuntime(calls, [], {
            outcomes: [
                {
                    kind: IssueExecutionOutcomeKind.Completed,
                    completion: "already-resolved",
                    resolutionSummary: "Already supported.",
                    evidence: ["src/options.ts supports this flag."],
                },
            ],
            handOffService: {
                handOff: async (_repo, _issue, input) => {
                    handOffs.push(input);
                    return { comment: "created", commentId: 1 };
                },
            },
        }),
    );
    expect(calls).not.toContain("closeIssue:42");
    expect(summary.counts[IssueExecutionOutcomeKind.HandOff]).toBe(1);
    expect(handOffs[0]?.body).toContain("already_resolved");
    expect(handOffs[0]?.body).toContain("src/options.ts supports this flag.");
});

test("a hand-off after opening a pull request links it instead of local patch diagnostics", async () => {
    const calls: string[] = [];
    const handOffs: GitHubHandOffInput[] = [];
    let reads = 0;
    const runtime = testRuntime(calls, [], {
        outcomes: [
            {
                kind: IssueExecutionOutcomeKind.HandOff,
                reason: HandOffReason.ImplementationExhausted,
                summary: "Review budget exhausted.",
                evidence: ["A review requested changes."],
                questions: ["Finish the pull request."],
                diagnosticsPath: "/tmp/patch",
            },
        ],
        handOffService: {
            handOff: async (_repo, _issue, input) => {
                handOffs.push(input);
                return { comment: "created", commentId: 1 };
            },
        },
    });
    await workflow(baseOptions, {
        ...runtime,
        githubPullRequests: {
            lookupByBranch: async () =>
                ++reads === 1
                    ? undefined
                    : {
                          number: 12,
                          url: "https://github.com/owner/repo/pull/12",
                          nodeId: "PR12",
                          state: "open",
                          draft: true,
                          headSha: "abc",
                      },
        },
    });
    expect(handOffs[0]?.body).toContain(
        "https://github.com/owner/repo/pull/12",
    );
    expect(handOffs[0]?.body).not.toContain("/tmp/patch");
});
describe("workflow parallel scheduling", () => {
    const issueNumbered = (
        number: number,
        extra: Partial<GitHubIssue> = {},
    ) => ({
        ...firstIssue,
        number,
        title: `Issue ${number}`,
        url: `https://github.com/owner/repo/issues/${number}`,
        ...extra,
    });
    const gatedExecution = () => {
        const started: number[] = [];
        const releases = new Map<number, () => void>();
        const executeGate = (context: IssueExecutionContext) =>
            new Promise<void>((resolve) => {
                started.push(context.issue.number);
                releases.set(context.issue.number, resolve);
            });
        const release = (number: number) => {
            const resolve = releases.get(number);
            if (resolve === undefined)
                throw new Error(`#${number} not running`);
            releases.delete(number);
            resolve();
        };
        return { started, executeGate, release };
    };
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
    const waitUntil = async (condition: () => boolean) => {
        for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
            await settle();
        }
        expect(condition()).toBe(true);
    };
    const limitsOf = (concurrency: number, maxIssuesInFlight: number) => () =>
        Promise.resolve({ concurrency, maxIssuesInFlight });

    test("starts independent issues together and holds a third for the run cap", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const gate = gatedExecution();
        const base = testRuntime(calls, states, {
            issueLists: [
                [issueNumbered(42), issueNumbered(43), issueNumbered(44)],
            ],
            executeGate: gate.executeGate,
        });
        const run = workflow(
            { ...baseOptions, runId: "parallel" },
            { ...base, schedulingLimits: limitsOf(2, 4) },
        );
        await waitUntil(() => gate.started.length === 2);
        expect(gate.started).toEqual([42, 43]);
        gate.release(43);
        await waitUntil(() => gate.started.length === 3);
        expect(gate.started).toEqual([42, 43, 44]);
        gate.release(42);
        gate.release(44);
        const summary = await run;
        expect(summary.counts.completed).toBe(3);
    });

    test("one process-wide pool caps issues in flight across runs and a lowered cap stops only new starts", async () => {
        const pool = makeIssueSlotPool();
        const limits = { concurrency: 4, maxIssuesInFlight: 2 };
        const read = () => Promise.resolve({ ...limits });
        const running = new Set<number>();
        let peak = 0;
        const gatedRun = (issues: number[]) => {
            const gate = gatedExecution();
            const executeGate = async (context: IssueExecutionContext) => {
                running.add(context.issue.number);
                peak = Math.max(peak, running.size);
                await gate.executeGate(context);
                running.delete(context.issue.number);
            };
            return { gate, executeGate, issues };
        };
        const a = gatedRun([42, 43]);
        const b = gatedRun([51, 52]);
        const runA = workflow(
            { ...baseOptions, runId: "run-a" },
            {
                ...testRuntime([], [], {
                    issueLists: [
                        a.issues.map((number) => issueNumbered(number)),
                    ],
                    executeGate: a.executeGate,
                }),
                issueSlots: pool,
                schedulingLimits: read,
            },
        );
        const runB = workflow(
            { ...baseOptions, runId: "run-b", workspace: "/tmp/ralphie-b" },
            {
                ...testRuntime([], [], {
                    issueLists: [
                        b.issues.map((number) => issueNumbered(number)),
                    ],
                    executeGate: b.executeGate,
                }),
                issueSlots: pool,
                schedulingLimits: read,
            },
        );
        const releaseOne = (): void => {
            const [number] = [...running];
            if (number === undefined) throw new Error("nothing running");
            (a.gate.started.includes(number) ? a.gate : b.gate).release(number);
        };
        await waitUntil(() => running.size === 2);
        await settle();
        expect(running.size).toBe(2);
        limits.maxIssuesInFlight = 1;
        releaseOne();
        await settle();
        expect(running.size).toBe(1);
        releaseOne();
        await waitUntil(() => running.size === 1);
        expect(peak).toBe(2);
        let finished = false;
        const drained = Promise.all([runA, runB]).then(() => {
            finished = true;
        });
        for (let round = 0; round < 200 && !finished; round += 1) {
            if (running.size > 0) releaseOne();
            await settle();
        }
        await drained;
        expect(peak).toBe(2);
    });

    test("a dependent starts only after its blocker is confirmed closed, and waits while the blocker awaits merge", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const blocked = issueNumbered(43);
        await workflow(
            { ...baseOptions, runId: "chain" },
            {
                ...testRuntime(calls, states, {
                    issueLists: [[issueNumbered(42), blocked]],
                    blockers: { 43: [issueNumbered(42)] },
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.Completed,
                            completion: "pushed-commit",
                            commitSha: "abc123",
                            reviewCount: 1,
                        },
                    ],
                }),
                schedulingLimits: limitsOf(2, 4),
            },
        );
        const closeIndex = calls.indexOf("closeIssue:42");
        const dependentIndex = calls.indexOf(
            "executeIssue:43:/tmp/ralphie/test-run/issues/43:develop:claude",
        );
        expect(closeIndex).toBeGreaterThan(-1);
        expect(dependentIndex).toBeGreaterThan(closeIndex);

        const awaitingCalls: string[] = [];
        const awaiting = await workflow(
            { ...baseOptions, runId: "waiting" },
            {
                ...testRuntime(awaitingCalls, [], {
                    issueLists: [[issueNumbered(42), blocked]],
                    blockers: { 43: [issueNumbered(42)] },
                    outcomes: [
                        {
                            kind: IssueExecutionOutcomeKind.AwaitingMerge,
                            pullRequestUrl:
                                "https://github.com/owner/repo/pull/9",
                            pullRequestNumber: 9,
                            commitSha: "abc123",
                            reviewCount: 1,
                        },
                    ],
                }),
                schedulingLimits: limitsOf(2, 4),
            },
        );
        expect(awaitingCalls).not.toContain(
            "executeIssue:43:/tmp/ralphie/test-run/issues/43:develop:claude",
        );
        expect(awaiting.counts[IssueExecutionOutcomeKind.AwaitingMerge]).toBe(
            1,
        );
        expect(awaiting.outcomes).toContainEqual({
            issueNumber: 43,
            outcome: {
                kind: IssueExecutionOutcomeKind.Skipped,
                reason: "Blocked by open issue #42.",
            },
        });
    });

    test("a failed issue does not restore, remove or stop an independent sibling", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const gate = gatedExecution();
        const runtime = testRuntime(calls, states, {
            issueLists: [[issueNumbered(42), issueNumbered(43)]],
            outcomes: [
                { kind: IssueExecutionOutcomeKind.Failed, message: "boom" },
                {
                    kind: IssueExecutionOutcomeKind.Completed,
                    completion: "pushed-commit",
                    commitSha: "abc123",
                    reviewCount: 1,
                },
            ],
            executeGate: gate.executeGate,
        });
        const run = workflow(
            { ...baseOptions, runId: "sibling" },
            { ...runtime, schedulingLimits: limitsOf(2, 4) },
        );
        await waitUntil(() => gate.started.length === 2);
        gate.release(42);
        await settle();
        gate.release(43);
        await expect(run).rejects.toThrow("Run drained with issue failures");
        expect(calls).toContain("closeIssue:43");
        expect(
            states
                .at(-1)
                ?.outcomes.map(({ issueNumber }) => issueNumber)
                .sort(),
        ).toEqual([42, 43]);
    });

    test("state saves never overlap and the final state holds every outcome once", async () => {
        let inSave = 0;
        let maxInSave = 0;
        const savedStates: RunState[] = [];
        const base = testRuntime([], [], {
            issueLists: [
                [issueNumbered(42), issueNumbered(43), issueNumbered(44)],
            ],
        });
        const slowStore: RunStateStoreService = {
            save: async (_path, state) => {
                inSave += 1;
                maxInSave = Math.max(maxInSave, inSave);
                await settle();
                savedStates.push(structuredClone(state));
                inSave -= 1;
            },
        };
        await workflow(
            { ...baseOptions, runId: "saves" },
            {
                ...base,
                runStateStore: slowStore,
                schedulingLimits: limitsOf(3, 4),
            },
        );
        expect(maxInSave).toBe(1);
        const final = savedStates.at(-1);
        expect(final?.status).toBe(RunStateStatus.Complete);
        expect(
            final?.outcomes.map(({ issueNumber }) => issueNumber).sort(),
        ).toEqual([42, 43, 44]);
        expect(final?.queue.pending).toEqual([]);
    });

    test("progress from interleaved issues keeps each record tied to its issue", async () => {
        const progressEvents: ProgressUpdate[] = [];
        const gate = gatedExecution();
        const runtime = testRuntime(
            [],
            [],
            {
                issueLists: [[issueNumbered(42), issueNumbered(43)]],
                executeGate: gate.executeGate,
            },
            progressEvents,
        );
        const run = workflow(
            { ...baseOptions, runId: "events" },
            { ...runtime, schedulingLimits: limitsOf(2, 4) },
        );
        await waitUntil(() => gate.started.length === 2);
        gate.release(43);
        await settle();
        gate.release(42);
        await run;
        const executing = progressEvents.filter(
            (event) =>
                event.stage === "issue-execution" && event.status === "started",
        );
        expect(executing.map((event) => event.issue?.number).sort()).toEqual([
            42, 43,
        ]);
        expect(progressEvents.at(-1)?.stage).toBe("run");
    });
});
describe("workflow parallel AFK triage", () => {
    const stateLabels = {
        "needs-triage": "needs-triage",
        "needs-info": "needs-info",
        "ready-for-agent": "ready-for-agent",
        "ready-for-human": "ready-for-human",
        wontfix: "wontfix",
    } as const;
    const handOff = {
        kind: "hand-off",
        reason: HandOffReason.NeedsHumanJudgment,
        summary: "A design call.",
        evidence: [],
        questions: ["Decide."],
    } as const;
    const needsTriage = (number: number): GitHubIssue => ({
        ...firstIssue,
        number,
        title: `Candidate ${number}`,
        url: `https://github.com/owner/repo/issues/${number}`,
        labels: ["needs-triage"],
    });

    const overlappingTriage = () => {
        let running = 0;
        let peak = 0;
        const service: TriageService = {
            triage: async () => {
                running += 1;
                peak = Math.max(peak, running);
                await new Promise((resolve) => setTimeout(resolve, 5));
                running -= 1;
                return handOff;
            },
        };
        return { service, peak: () => peak };
    };

    const runTriage = async (concurrency: number) => {
        const overlap = overlappingTriage();
        await workflow(
            {
                ...baseOptions,
                runId: `triage-${concurrency}`,
                triage: { labels: stateLabels, requireLabels: [] },
            },
            {
                ...testRuntime([], [], {
                    issueLists: [[], [needsTriage(60), needsTriage(61)]],
                    triageService: overlap.service,
                }),
                schedulingLimits: () =>
                    Promise.resolve({ concurrency, maxIssuesInFlight: 4 }),
            },
        );
        return overlap.peak();
    };

    test("a single slot per run serializes triage candidates", async () => {
        expect(await runTriage(1)).toBe(1);
    });

    test("candidates triage together when the run has slots to spare", async () => {
        expect(await runTriage(2)).toBe(2);
    });
});
describe("workflow run control", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const executed = (calls: ReadonlyArray<string>) =>
        calls.filter((call) => call.startsWith("executeIssue:"));
    const sessionCut = (signal: AbortSignal | undefined) =>
        new Promise<never>((_resolve, reject) => {
            signal?.addEventListener(
                "abort",
                () => reject(new RalphieError({ message: "session cut" })),
                { once: true },
            );
        });

    test("pausing before the run starts no issue until resume", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const control = makeRunControl();
        control.pause();
        const run = workflow(baseOptions, {
            ...testRuntime(calls, states, {
                issueLists: [[firstIssue, secondIssue]],
            }),
            runControl: control,
        });
        await settle();
        expect(executed(calls)).toEqual([]);
        control.resume();
        await run;
        expect(executed(calls)).toHaveLength(2);
    });

    test("stop lets the in-flight issue finish, starts nothing new, keeps the workspace, and records stopped", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const control = makeRunControl();
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const summary = await (async () => {
            const run = workflow(baseOptions, {
                ...testRuntime(calls, states, {
                    issueLists: [[firstIssue, secondIssue]],
                    executeGate: async (context) => {
                        if (context.issue.number !== 42) return;
                        markStarted();
                        await gate;
                    },
                }),
                runControl: control,
            });
            await started;
            control.stop();
            release();
            return await run;
        })();
        expect(summary.outcomes.map(({ issueNumber }) => issueNumber)).toEqual([
            42,
        ]);
        expect(executed(calls).map((call) => call.split(":")[1])).toEqual([
            "42",
        ]);
        expect(states.some((state) => state.stopRequested === true)).toBe(true);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(states.at(-1)?.runOutcome).toEqual({ kind: "stopped" });
        expect(
            states.at(-1)?.queue.pending.map(({ number }) => number),
        ).toEqual([43]);
        // The workspace is removed once, at run start; a stop keeps it.
        expect(
            calls.filter(
                (call) => call === "removeWorkspace:/tmp/ralphie/test-run",
            ),
        ).toHaveLength(1);
    });

    test("a stop on a paused run thaws it and the held issue finishes", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const control = makeRunControl();
        control.pause();
        const run = workflow(baseOptions, {
            ...testRuntime(calls, states, {
                issueLists: [[firstIssue, secondIssue]],
            }),
            runControl: control,
        });
        await settle();
        control.stop();
        const summary = await run;
        expect(executed(calls)).toEqual([]);
        expect(summary.outcomes).toEqual([]);
        expect(states.at(-1)?.runOutcome).toEqual({ kind: "stopped" });
    });

    test("end cuts every in-flight issue, which ends interrupted with GitHub untouched", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const control = makeRunControl();
        let startedCount = 0;
        let markBothStarted!: () => void;
        const bothStarted = new Promise<void>((resolve) => {
            markBothStarted = resolve;
        });
        const run = workflow(
            { ...baseOptions, concurrency: 2 },
            {
                ...testRuntime(calls, states, {
                    issueLists: [[firstIssue, secondIssue]],
                    executeGate: async (context) => {
                        startedCount += 1;
                        if (startedCount === 2) markBothStarted();
                        await sessionCut(context.signal);
                    },
                }),
                runControl: control,
            },
        );
        await bothStarted;
        control.end();
        let thrown: unknown;
        try {
            await run;
        } catch (error) {
            thrown = error;
        }
        expect(String(thrown)).toContain("Run ended");
        expect(exitCodeForError(thrown, control.signal)).toBe(130);
        expect(states.at(-1)?.runOutcome).toEqual({ kind: "ended" });
        expect(
            states
                .at(-1)
                ?.outcomes.map(({ issueNumber, outcome }) => [
                    issueNumber,
                    outcome.kind,
                ]),
        ).toEqual([
            [42, IssueExecutionOutcomeKind.Interrupted],
            [43, IssueExecutionOutcomeKind.Interrupted],
        ]);
        expect(calls.filter((call) => call.startsWith("closeIssue:"))).toEqual(
            [],
        );
        expect(
            calls.filter((call) => call.startsWith("save:hand-off")),
        ).toEqual([]);
    });

    test("a normal drain records the drained outcome", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        await workflow(baseOptions, testRuntime(calls, states));
        expect(states.at(-1)?.runOutcome).toEqual({ kind: "drained" });
        expect(states.at(-1)?.stopRequested).toBeUndefined();
    });

    test("pauses hold a session before it starts and resume releases it", async () => {
        const started: string[] = [];
        const inner = {
            run: (request: { readonly role: string }) => {
                started.push(request.role);
                return Promise.resolve({ ok: true });
            },
        } as unknown as HarnessService;
        const control = makeRunControl();
        const held = holdSessionsWhilePaused(inner, control);
        control.pause();
        const session = held.run({ role: "implementer" } as never);
        await settle();
        expect(started).toEqual([]);
        control.resume();
        await session;
        expect(started).toEqual(["implementer"]);
    });
});
describe("workflow issue settings (ADR-0010)", () => {
    /** Default roles with the implementer on `model`. */
    const settingsWith = (model: string): IssueSettings => {
        const roles = defaultRoles();
        return {
            roles: {
                ...roles,
                implementer: { ...roles.implementer, model },
            },
        };
    };
    const differLines = (events: ReadonlyArray<ProgressUpdate>) =>
        events.filter((event) => event.message.includes(" differ from #"));
    /** An executor that builds each session request from the issue's own context. */
    const contextRequestExecutor = (calls: string[]): IssueExecutorService => ({
        execute: async (context) => {
            const request = sessionRequest(context.agent, {
                role: "implementer",
                issue: context.issue.number,
                directory: context.repositoryPath,
                title: "implement",
                prompt: "Implement the issue.",
            });
            const outcome = await context.agent.harness.run(request);
            calls.push(
                `session:${context.issue.number}:${outcome.ok ? "ok" : outcome.failure.kind}`,
            );
            if (!outcome.ok)
                throw sessionFailure("implementer", outcome.failure);
            return {
                kind: IssueExecutionOutcomeKind.Completed,
                completion: "pushed-commit",
                commitSha: "abc123",
                reviewCount: 1,
            };
        },
    });

    test("each issue start re-reads the settings, and only the next issue takes a change", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        const contexts: IssueExecutionContext[] = [];
        let reads = 0;
        await workflow(baseOptions, {
            ...testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue, secondIssue]],
                    executionContexts: contexts,
                },
                events,
            ),
            issueSettings: async () => {
                reads += 1;
                return {
                    valid: true,
                    settings: settingsWith(reads === 1 ? "model-a" : "model-b"),
                };
            },
        });
        expect(reads).toBe(2);
        expect(
            contexts.map((context) => context.agent.roles.implementer.model),
        ).toEqual(["model-a", "model-b"]);
        expect(differLines(events).map((event) => event.message)).toEqual([
            "Settings for #43 differ from #42: roles.implementer.model.",
        ]);
        expect(differLines(events)[0]?.details).toMatchObject({
            issueNumber: 43,
            previousIssueNumber: 42,
            changed: ["roles.implementer.model"],
        });
        expect(
            states
                .at(-1)
                ?.issueSettings?.map(({ issueNumber, settings }) => [
                    issueNumber,
                    settings.roles.implementer.model,
                ]),
        ).toEqual([
            [42, "model-a"],
            [43, "model-b"],
        ]);
    });

    test("an unchanged re-read logs no settings change", async () => {
        const events: ProgressUpdate[] = [];
        await workflow(baseOptions, {
            ...testRuntime(
                [],
                [],
                { issueLists: [[firstIssue, secondIssue]] },
                events,
            ),
            issueSettings: async () => ({
                valid: true,
                settings: settingsWith("model-a"),
            }),
        });
        expect(differLines(events)).toEqual([]);
    });

    test("invalid settings stall the run until a later read is valid, and no issue starts before", async () => {
        const calls: string[] = [];
        const events: ProgressUpdate[] = [];
        const contexts: IssueExecutionContext[] = [];
        let reads = 0;
        await workflow(baseOptions, {
            ...testRuntime(
                calls,
                [],
                { issueLists: [[firstIssue]], executionContexts: contexts },
                events,
            ),
            issueSettings: async () => {
                reads += 1;
                return reads < 3
                    ? {
                          valid: false,
                          message:
                              "Invalid configuration in config.yaml: approval: nope",
                      }
                    : { valid: true, settings: settingsWith("model-a") };
            },
        });
        expect(reads).toBe(3);
        expect(contexts).toHaveLength(1);
        expect(stallEvents(events)).toMatchObject([
            { status: "started", details: { fault: "config" } },
            { status: "succeeded", details: { fault: "config" } },
        ]);
    });

    test("a model fault clears when the settings change, and the step restarts fresh on the new model without an attempt", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const events: ProgressUpdate[] = [];
        // A clock whose sleeps yield, so the watch for a change can run.
        const yieldingClock: Clock = {
            now: () => new Date("2026-09-11T00:00:00.000Z"),
            sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
        };
        let reads = 0;
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    {
                        failure: {
                            kind: "model",
                            message: "Unknown model x",
                            harnessSessionID: "session-1",
                        },
                    },
                    { text: "done" },
                ],
            },
        });
        await workflow(baseOptions, {
            ...testRuntime(
                calls,
                states,
                {
                    issueLists: [[firstIssue]],
                    issueExecutor: contextRequestExecutor(calls),
                },
                events,
            ),
            clock: yieldingClock,
            harness: fake.service,
            issueSettings: async () => {
                reads += 1;
                return {
                    valid: true,
                    settings: settingsWith(reads === 1 ? "model-a" : "model-b"),
                };
            },
        });
        expect(fake.requests).toHaveLength(2);
        expect(fake.requests[0]).toMatchObject({ model: "model-a" });
        expect(fake.requests[1]).toMatchObject({ model: "model-b" });
        expect(fake.requests[1]?.resumeSessionID).toBeUndefined();
        expect(fake.requests[1]?.prompt).toBe("Implement the issue.");
        expect(calls.filter((call) => call.startsWith("session:"))).toEqual([
            "session:42:ok",
        ]);
        expect(stallEvents(events).map((event) => event.status)).toEqual([
            "started",
            "succeeded",
        ]);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
    });
});

describe("workflow interrupted runs (ADR-0009)", () => {
    test("an interrupt with two issues in flight saves both as in flight, with their outcomes interrupted and no checkout restored", async () => {
        const calls: string[] = [];
        const states: RunState[] = [];
        const controller = new AbortController();
        let started = 0;
        let bothStarted!: () => void;
        const ready = new Promise<void>((resolve) => {
            bothStarted = resolve;
        });
        const run = workflow(
            { ...baseOptions, concurrency: 2, signal: controller.signal },
            testRuntime(calls, states, {
                issueLists: [[firstIssue, secondIssue]],
                executeGate: async (context) => {
                    started += 1;
                    if (started === 2) bothStarted();
                    await new Promise<never>((_resolve, reject) => {
                        const cut = () =>
                            reject(
                                new RalphieError({ message: "session cut" }),
                            );
                        if (context.signal?.aborted === true) cut();
                        context.signal?.addEventListener("abort", cut, {
                            once: true,
                        });
                    });
                },
            }),
        );
        await ready;
        controller.abort();
        await expect(run).rejects.toThrow("Run cancelled");
        const saved = states.at(-1);
        expect(saved?.status).toBe(RunStateStatus.Interrupted);
        expect(
            saved?.inFlight?.map(({ issueNumber, stage }) => [
                issueNumber,
                stage,
            ]),
        ).toEqual([
            [42, "issue-execution"],
            [43, "issue-execution"],
        ]);
        expect(
            saved?.outcomes.map(({ issueNumber, outcome }) => [
                issueNumber,
                outcome.kind,
            ]),
        ).toEqual([
            [42, IssueExecutionOutcomeKind.Interrupted],
            [43, IssueExecutionOutcomeKind.Interrupted],
        ]);
        expect(calls).not.toContain("restoreCheckout");
    });

    const delivered = { ...baseOptions, branch: "develop" };
    const cutAt = (signal: AbortSignal | undefined) =>
        new Promise<never>((_resolve, reject) => {
            const cut = () =>
                reject(new RalphieError({ message: "session cut" }));
            if (signal?.aborted === true) cut();
            signal?.addEventListener("abort", cut, { once: true });
        });

    /** Interrupts the first run while issue 42 is in flight, returning its saved state. */
    const interruptedState = async (
        options: TestRuntimeOptions = {},
    ): Promise<RunState> => {
        const states: RunState[] = [];
        const controller = new AbortController();
        await expect(
            workflow(
                { ...delivered, signal: controller.signal },
                testRuntime([], states, {
                    issueLists: [[firstIssue, secondIssue]],
                    abortOnExecute: controller,
                    ...options,
                }),
            ),
        ).rejects.toThrow("Run cancelled");
        const state = states.at(-1);
        if (state === undefined) throw new Error("No state was saved");
        return state;
    };

    test("a resumed run keeps its id and workspace, finishes the interrupted issue, then takes the queue", async () => {
        const saved = await interruptedState();
        expect(saved.status).toBe(RunStateStatus.Interrupted);
        const calls: string[] = [];
        const states: RunState[] = [];
        await workflow(
            { ...delivered, runId: saved.runId, resume: saved },
            testRuntime(calls, states, {
                issueLists: [[firstIssue, secondIssue]],
            }),
        );
        // Only the final cleanup removes the workspace; a resume never clears it first.
        expect(
            calls.filter((call) => call.startsWith("removeWorkspace:")),
        ).toEqual(["removeWorkspace:/tmp/ralphie/test-run"]);
        expect(
            calls
                .filter((call) => call.startsWith("executeIssue:"))
                .map((call) => call.split(":")[1]),
        ).toEqual(["42", "43"]);
        expect(states[0]?.runId).toBe(saved.runId);
        expect(states[0]?.status).toBe(RunStateStatus.Active);
        expect(states.at(-1)?.status).toBe(RunStateStatus.Complete);
        expect(
            states.at(-1)?.outcomes.map(({ issueNumber }) => issueNumber),
        ).toEqual([42, 43]);
    });

    test("a resumed issue saved at hand-off finishes that hand-off and is not adopted again", async () => {
        const saved = await interruptedState();
        const resumed: RunState = {
            ...saved,
            inFlight: saved.inFlight?.map((record) =>
                record.issueNumber === 42
                    ? { ...record, stage: "hand-off" }
                    : record,
            ),
            outcomes: [
                {
                    issueNumber: 42,
                    outcome: {
                        kind: IssueExecutionOutcomeKind.HandOff,
                        reason: HandOffReason.ImplementationExhausted,
                        summary: "Review budget exhausted.",
                        evidence: ["A review requested changes."],
                        questions: ["Finish the pull request."],
                        route: "hand-off",
                    },
                },
            ],
        } as RunState;
        const calls: string[] = [];
        const handOffs: GitHubHandOffInput[] = [];
        await workflow(
            { ...delivered, runId: saved.runId, resume: resumed },
            {
                ...testRuntime(calls, [], {
                    issueLists: [[firstIssue]],
                    handOffService: {
                        handOff: async (_repo, _issue, input) => {
                            handOffs.push(input);
                            return { comment: "created", commentId: 1 };
                        },
                    },
                }),
                githubPullRequests: {
                    lookupByBranch: async () => ({
                        number: 12,
                        url: "https://github.com/owner/repo/pull/12",
                        nodeId: "PR12",
                        state: "open",
                        draft: true,
                        headSha: "e".repeat(40),
                    }),
                },
                gitDeliveryBranches: {
                    prepare: async () => "unused",
                    attach: async () => {},
                    inspect: async () => ({
                        head: "e".repeat(40),
                        fixedPoint: "f".repeat(40),
                        commits: [
                            {
                                sha: "1".repeat(40),
                                parents: 1,
                                message: "Candidate\n\nRalphie-Run: earlier",
                            },
                        ],
                    }),
                },
            },
        );
        expect(calls.some((call) => call.startsWith("executeIssue:42"))).toBe(
            false,
        );
        expect(handOffs[0]?.body).toContain(
            "https://github.com/owner/repo/pull/12",
        );
    });

    test("a resumed run does not save the same issue's settings twice", async () => {
        const saved = await interruptedState();
        const states: RunState[] = [];
        await workflow(
            { ...delivered, runId: saved.runId, resume: saved },
            testRuntime([], states, {
                issueLists: [[firstIssue, secondIssue]],
            }),
        );
        expect(
            states.at(-1)?.issueSettings?.map(({ issueNumber }) => issueNumber),
        ).toEqual([42, 43]);
    });

    test("a resumed run keeps the intake settings it started with", async () => {
        const saved = await interruptedState();
        const states: RunState[] = [];
        await workflow(
            {
                ...delivered,
                issueFilters: {
                    labels: ["changed"],
                    sort: IssueSort.Updated,
                    order: IssueOrder.Descending,
                },
                runId: saved.runId,
                resume: saved,
            },
            testRuntime([], states, { issueLists: [[firstIssue]] }),
        );
        expect(states.at(-1)?.runSettings?.issueFilters).toEqual({
            labels: ["bug"],
            sort: IssueSort.Created,
            order: IssueOrder.Ascending,
        });
    });

    test("an issue whose closure was saved finishes from its saved outcome without running again", async () => {
        const states: RunState[] = [];
        await expect(
            workflow(
                delivered,
                testRuntime([], states, {
                    issueLists: [[firstIssue]],
                    closeFailure: new RalphieError({
                        message: "close response lost",
                    }),
                }),
            ),
        ).rejects.toThrow("close response lost");
        const saved = states.at(-1);
        if (saved === undefined) throw new Error("No state was saved");
        expect(saved.inFlight).toMatchObject([
            { issueNumber: 42, stage: "issue-closure" },
        ]);
        const calls: string[] = [];
        await workflow(
            { ...delivered, runId: saved.runId, resume: saved },
            testRuntime(calls, [], { issueLists: [[firstIssue]] }),
        );
        expect(calls).toContain("closeIssue:42");
        expect(
            calls.filter((call) => call.startsWith("executeIssue:")),
        ).toEqual([]);
    });

    test("a missing or mismatched worktree is rebuilt at the saved base, and the step restarts", async () => {
        const saved = await interruptedState({
            refreshedIssues: {},
        });
        const saved2: RunState = {
            ...saved,
            inFlight: (saved.inFlight ?? []).map((record) => ({
                ...record,
                worktreeHead: "f".repeat(40),
            })),
        };
        const calls: string[] = [];
        const rebuilt: string[] = [];
        const runtime = testRuntime(calls, [], {
            issueLists: [[firstIssue, secondIssue]],
        });
        await workflow(
            { ...delivered, runId: saved2.runId, resume: saved2 },
            {
                ...runtime,
                gitRepository: {
                    ...runtime.gitRepository,
                    worktreeHead: async () => "0".repeat(40),
                    removeWorktree: async (_clone, path) => {
                        rebuilt.push(`remove:${path}`);
                    },
                    createWorktree: async (_clone, path, base) => {
                        rebuilt.push(`create:${path}:${base}`);
                    },
                },
            },
        );
        const checkpointHead = saved2.inFlight?.[0]?.checkpoint.head;
        // The rebuild comes first; the finished issue's worktree is removed after it.
        expect(
            rebuilt.filter((entry) => entry.includes("/issues/42")).slice(0, 2),
        ).toEqual([
            "remove:/tmp/ralphie/test-run/issues/42",
            `create:/tmp/ralphie/test-run/issues/42:${checkpointHead}`,
        ]);
        expect(
            calls.filter(
                (call) =>
                    call ===
                    "executeIssue:42:/tmp/ralphie/test-run/issues/42:develop:claude",
            ),
        ).toHaveLength(1);
    });

    test("an interrupted issue closed while the run was down leaves the run and its worktree is removed", async () => {
        const saved = await interruptedState();
        const removed: string[] = [];
        const runtime = testRuntime([], [], {
            issueLists: [[secondIssue]],
            refreshedIssues: {
                42: { ...firstIssue, state: "closed" },
            },
        });
        const states: RunState[] = [];
        await workflow(
            { ...delivered, runId: saved.runId, resume: saved },
            {
                ...runtime,
                runStateStore: {
                    save: async (_path, state) => {
                        states.push(state);
                    },
                },
                gitRepository: {
                    ...runtime.gitRepository,
                    worktreeHead: async () => "1".repeat(40),
                    removeWorktree: async (_clone, path) => {
                        removed.push(path);
                    },
                },
            },
        );
        // Issue 43's worktree is removed once it finishes; 42's leaves with the closure.
        expect(removed).toContain("/tmp/ralphie/test-run/issues/42");
        expect(
            states
                .at(-1)
                ?.outcomes.find(({ issueNumber }) => issueNumber === 42)
                ?.outcome.kind,
        ).toBe(IssueExecutionOutcomeKind.Skipped);
    });

    test("a resumed run whose branch changed ends with that reason and says so", async () => {
        const saved = await interruptedState();
        const states: RunState[] = [];
        await expect(
            workflow(
                {
                    ...delivered,
                    runId: saved.runId,
                    resume: { ...saved, branch: "main" },
                },
                testRuntime([], states, { issueLists: [[firstIssue]] }),
            ),
        ).rejects.toThrow("the branch changed from main to develop");
        expect(states.at(-1)).toMatchObject({
            status: RunStateStatus.Complete,
            runOutcome: { kind: "ended" },
        });
    });

    test("the saved session id of an interrupted issue resumes its session, and a failed resume starts a fresh one", async () => {
        const controller = new AbortController();
        const states: RunState[] = [];
        const first = makeFakeHarness({
            roles: {
                implementer: [{ text: "ok", harnessSessionID: "session-1" }],
            },
        });
        const interruptingExecutor: IssueExecutorService = {
            execute: async (context) => {
                await context.agent.harness.run({
                    role: "implementer",
                    issue: context.issue.number,
                    harness: "claude",
                    prompt: "Implement the issue.",
                    directory: context.repositoryPath,
                    access: "safe",
                    timeoutMs: 60_000,
                });
                controller.abort();
                await cutAt(context.signal);
                throw new Error("unreachable");
            },
        };
        await expect(
            workflow(
                { ...delivered, signal: controller.signal },
                {
                    ...testRuntime([], states, {
                        issueLists: [[firstIssue]],
                        issueExecutor: interruptingExecutor,
                    }),
                    harness: first.service,
                },
            ),
        ).rejects.toThrow("Run cancelled");
        const saved = states.at(-1);
        if (saved === undefined) throw new Error("No state was saved");
        expect(saved.inFlight?.[0]?.sessions).toEqual([
            { role: "implementer", harnessSessionID: "session-1" },
        ]);

        const second = makeFakeHarness({
            roles: {
                implementer: [
                    {
                        failure: {
                            kind: "harness",
                            message: "could not resume",
                        },
                    },
                    { text: "ok", harnessSessionID: "session-2" },
                ],
            },
        });
        await workflow(
            { ...delivered, runId: saved.runId, resume: saved },
            {
                ...testRuntime([], [], {
                    issueLists: [[firstIssue]],
                    issueExecutor: sessionExecutor([]),
                }),
                harness: second.service,
            },
        );
        expect(
            second.requests.map((request) => request.resumeSessionID),
        ).toEqual(["session-1", undefined]);
    });
});