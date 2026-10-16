import { makeAutoMergeService } from "./auto-merge.ts";
import type { Clock } from "../../run/ports.ts";
import type { GitBaseMergeService } from "../../git/ports.ts";
import type { GitHubMergeService } from "../../github/ports.ts";
import type {
    GitHubPullRequest,
    GitHubPullRequestService,
} from "../../github/ports.ts";
import { withDisclaimer } from "../domain/hand-off.ts";
import type {
    GitIssueOperationsService,
    GitRemoteSafetyService,
    IssueCheckpoint,
} from "../../git/ports.ts";
import {
    buildReviewFixPrompt,
    buildReviewResumePrompt,
    buildSpecReviewPrompt,
    buildStandardsReviewPrompt,
    buildVerificationFixPrompt,
    buildVerificationResumePrompt,
    PROMPT_DIFF_LIMIT,
} from "../../agent/prompts.ts";
import { type FixSession, runFix } from "./fix-session.ts";
import { requestStructuredOutput } from "../../agent/structured-output.ts";
import type { HandOffRequest } from "../../agent/task-session.ts";
import { z } from "zod";
import {
    skillInvocation,
    skillLocation,
} from "../../harness/app/skill-injection.ts";
import type {
    ProgressStage,
    ProgressReporterService,
} from "../../progress/ports.ts";
import { RalphieError } from "../../shared/error.ts";
import {
    IssueExecutionOutcomeKind,
    type WorkflowExecutorInput,
    type WorkflowExecutorResult,
} from "./execution-model.ts";
import { IssueArtifactKind } from "./artifacts.ts";
import {
    type CommitMessageDecision,
    ReviewVerdict,
    HandOffReason,
} from "../domain/decisions.ts";
import {
    combineReviews,
    specReviewSchema,
    standardsReviewSchema,
} from "../domain/review-gate.ts";
import {
    ReviewRecoveryError,
    type IssueRecoveryService,
    type ReviewAttempt,
} from "./recovery.ts";
import { assertProtectedDecisionsAuthorized } from "../domain/scope-policy.ts";
import {
    type IssueVerificationService,
    type VerificationEvidence,
    VerificationCommandError,
} from "./verification.ts";
import type { ReviewEvidenceFiles } from "./review-evidence.ts";
import type { DeliveryAdoption } from "./execution-model.ts";
import { intentRecorderFor, performGitHubIntent } from "./github-intent.ts";
import { reviewMarker } from "../domain/github-intent.ts";
import type { GitHubDeliveryLookupService } from "../../github/ports.ts";
import {
    checkSignal,
    issueProgress,
    reviewBudget,
    stage,
    verificationFixBudget,
} from "./implementation-stage.ts";

type VerificationResult =
    | { readonly status: "passed"; readonly verification: VerificationEvidence }
    | WorkflowExecutorResult;

type VerificationAttempt =
    | { readonly status: "passed"; readonly verification: VerificationEvidence }
    | {
          readonly status: "repairable";
          readonly error: VerificationCommandError;
      };

/**
 * The mutable view of the review loop's checkout: where HEAD is (the
 * checkpoint, or the newest published candidate commit), the invariant sessions
 * must leave intact, and the candidate subjects so far.
 */
type ReviewState = {
    head: string;
    nextSubject?: string;
    baseMerge?: boolean;
    pullRequest?: GitHubPullRequest;
    /** Set for an adopted delivery branch: its head is already published. */
    adopted?: true;
    invariant: { readonly branch: string; readonly head: string };
    readonly candidateSubjects: string[];
    /** The implementer's session, which fixes continue. */
    readonly fix: FixSession;
};

const sameBlockingFindings = (
    previous: ReviewAttempt | undefined,
    current: ReviewAttempt,
): boolean =>
    previous?.decision.verdict === ReviewVerdict.ChangesRequested &&
    JSON.stringify(previous.decision.findings) ===
        JSON.stringify(current.decision.findings);

export type ReviewFixOutcome = {
    readonly status: "staged";
    readonly unresolvedFindings: ReadonlyArray<string>;
};

export type AutoMergeDependencies = {
    readonly github: GitHubMergeService;
    readonly baseMerge: GitBaseMergeService;
    readonly clock: Clock;
};

export type CandidateReviewDependencies = {
    readonly autoMerge?: AutoMergeDependencies | undefined;
    /** Reads the delivery branch's pull request, to recover an intent that landed. */
    readonly deliveryLookup?: GitHubDeliveryLookupService | undefined;
    readonly operations: GitIssueOperationsService;
    readonly remoteSafety: GitRemoteSafetyService;
    readonly recovery: IssueRecoveryService;
    readonly progress: ProgressReporterService;
    readonly verification: IssueVerificationService;
    readonly pullRequests?: GitHubPullRequestService | undefined;
    readonly reviewEvidence?: ReviewEvidenceFiles | undefined;
    /** Route a session's hand-off request; undefined when there is none. */
    readonly routeSignal: (
        input: WorkflowExecutorInput,
        request: HandOffRequest | undefined,
        checkpoint: IssueCheckpoint,
    ) => Promise<WorkflowExecutorResult | undefined>;
};

export type CandidateReviewService = {
    /**
     * Verify and publish candidates, review both axes and fix until
     * approval; then mark the PR ready, escalate, or fail.
     */
    readonly run: (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        invariant: { readonly branch: string; readonly head: string },
        fix: FixSession,
        adoption?: DeliveryAdoption,
    ) => Promise<WorkflowExecutorResult>;
};

/** The loop's starting view: the adopted head when there is one, else the checkpoint. */
const initialReviewState = (
    checkpoint: IssueCheckpoint,
    invariant: { readonly branch: string; readonly head: string },
    fix: FixSession,
    adoption: DeliveryAdoption | undefined,
): ReviewState => ({
    head: adoption?.head ?? checkpoint.sha,
    invariant,
    candidateSubjects: [],
    fix,
    ...(adoption === undefined
        ? {}
        : {
              adopted: true,
              ...(adoption.pullRequest === undefined
                  ? {}
                  : { pullRequest: adoption.pullRequest }),
          }),
});

/** The two-axis review gate over delivery commits. */
export const makeCandidateReview = ({
    operations,
    remoteSafety,
    recovery,
    progress,
    verification,
    reviewEvidence,
    pullRequests,
    deliveryLookup,
    routeSignal,
    autoMerge,
}: CandidateReviewDependencies): CandidateReviewService => {
    const verifyStagedChanges = async (
        input: WorkflowExecutorInput,
    ): Promise<VerificationEvidence> => {
        const diff = await operations.readStagedBinaryDiff(
            input.context.repositoryPath,
        );
        assertProtectedDecisionsAuthorized(input.context.issue, diff);
        const commands = input.context.verificationCommands ?? [];
        return stage(
            progress,
            input,
            "verification",
            "Running deterministic verification...",
            () => verification.verify(input.context.repositoryPath, commands),
            (evidence) =>
                evidence.commands.length === 0
                    ? "Deterministic verification skipped (no pre-commit hook or verify commands)."
                    : "Deterministic verification passed.",
        );
    };

    const reportFreshFixer =
        (input: WorkflowExecutorInput, progressStage: ProgressStage) =>
        (reason: string) =>
            progress.emit({
                ...issueProgress(input),
                stage: progressStage,
                status: "info",
                message: `Starting a fresh fixer session: ${reason}.`,
            });

    const repairVerificationFailure = async (
        input: WorkflowExecutorInput,
        state: Pick<ReviewState, "invariant" | "fix">,
        failure: VerificationCommandError,
        attempt: number,
    ): Promise<void> => {
        const { context } = input;
        const stagedDiff = await operations.readStagedBinaryDiff(
            context.repositoryPath,
        );
        await stage(
            progress,
            input,
            "verification-fix",
            `Repairing deterministic verification (attempt ${attempt}/${verificationFixBudget(context)})...`,
            () =>
                runFix(context.agent, state.fix, {
                    directory: context.repositoryPath,
                    issue: context.issue.number,
                    title: `Repair verification for issue #${context.issue.number} (attempt ${attempt})`,
                    resumePrompt: buildVerificationResumePrompt({
                        diagnoseInvocation: skillInvocation(
                            state.fix.harness,
                            "diagnosing-bugs",
                        ),
                        failedVerification: failure.verification,
                    }),
                    freshPrompt: buildVerificationFixPrompt({
                        issue: context.issue,
                        repositoryPath: context.repositoryPath,
                        targetBranch: context.targetBranch,
                        stagedDiff,
                        failedVerification: failure.verification,
                    }),
                    onFreshSession: reportFreshFixer(input, "verification-fix"),
                    repositoryInvariant: state.invariant,
                    verifyRepositoryInvariant:
                        context.repositoryInvariant.verify,
                    progress,
                    progressStage: "verification-fix",
                    progressIssue: issueProgress(input).issue,
                    signal: context.signal,
                }),
            "Verification-fix agent finished; deterministic verification pending.",
            undefined,
            { attempt, maxAttempts: verificationFixBudget(context) },
        );
        checkSignal(context.signal);
        await stage(
            progress,
            input,
            "change-staging",
            `Restaging verification-fix changes (attempt ${attempt})...`,
            () => operations.stageAll(context.repositoryPath),
            "Verification-fix changes staged.",
            undefined,
            { attempt, maxAttempts: verificationFixBudget(context) },
        );
    };

    const ensureVerificationPassing = async (
        input: WorkflowExecutorInput,
        state: Pick<ReviewState, "invariant" | "fix">,
    ): Promise<VerificationResult> => {
        const attemptVerification = async (): Promise<VerificationAttempt> => {
            try {
                return {
                    status: "passed",
                    verification: await verifyStagedChanges(input),
                };
            } catch (error) {
                if (!(error instanceof VerificationCommandError)) throw error;
                return { status: "repairable", error };
            }
        };
        const maxFixes = verificationFixBudget(input.context);
        for (let attempt = 1; attempt <= maxFixes; attempt += 1) {
            const verification = await attemptVerification();
            if (verification.status === "passed") return verification;
            await repairVerificationFailure(
                input,
                state,
                verification.error,
                attempt,
            );
        }
        const finalVerification = await attemptVerification();
        return finalVerification.status === "passed"
            ? finalVerification
            : {
                  kind: IssueExecutionOutcomeKind.Failed,
                  message: `Deterministic verification still failed after ${maxFixes} repair attempts: ${finalVerification.error.message}`,
                  exhausted: true,
              };
    };

    const candidateMessage = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
        attempt: number,
    ): Promise<CommitMessageDecision> => {
        if (state.nextSubject !== undefined)
            return { subject: state.nextSubject };
        if (state.candidateSubjects.length > 0)
            return { subject: `Address review round ${attempt - 1}` };
        if (state.adopted === true)
            return {
                subject:
                    attempt === 1
                        ? "Repair adopted delivery branch"
                        : `Address review round ${attempt - 1}`,
            };
        return await input.artifacts.read(
            IssueArtifactKind.CommitMessageDecision,
        );
    };

    /**
     * An adopted head is already published, so the first attempt commits only
     * when a verification repair staged changes on top of it.
     */
    const hasCandidateToPublish = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
    ): Promise<boolean> =>
        state.adopted !== true ||
        state.candidateSubjects.length > 0 ||
        (await operations.hasStagedChanges(input.context.repositoryPath));

    /** Commit and publish the verified staged tree before reviewing it. */
    const commitCandidate = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
        attempt: number,
    ): Promise<void> => {
        const { context } = input;
        const original = await candidateMessage(input, state, attempt);
        const message = {
            ...original,
            body: [original.body, `Ralphie-Run: ${context.runId}`]
                .filter(Boolean)
                .join("\n\n"),
        };
        const previousHead = state.head;
        checkSignal(context.signal);
        const candidate = await stage(
            progress,
            input,
            "commit",
            `Creating candidate commit (attempt ${attempt}/${reviewBudget(context)})...`,
            () => operations.commit(context.repositoryPath, message),
            "Candidate commit created.",
            undefined,
            { attempt, maxAttempts: reviewBudget(context) },
        );
        state.head = candidate.sha;
        state.invariant = { branch: checkpoint.branch, head: candidate.sha };
        state.candidateSubjects.push(message.subject);
        await input.artifacts.write(
            IssueArtifactKind.CreatedCommit,
            candidate,
            context.signal,
        );
        await remoteSafety.verifyDirectPush({
            repository: context.repository,
            repositoryPath: context.repositoryPath,
            branch: context.targetBranch,
            intendedBaseSha: previousHead,
            expectedCommitSha: candidate.sha,
            allowMissingBranch: attempt === 1 && state.adopted !== true,
            ...(state.baseMerge ? { allowBaseMerge: true } : {}),
            pushMode: "non-force",
        });
        checkSignal(context.signal);
        await operations.push(
            context.repositoryPath,
            context.targetBranch,
            candidate.sha,
        );
        delete state.nextSubject;
        delete state.baseMerge;
        if (pullRequests === undefined)
            throw new RalphieError({
                message: "PR delivery requires a pull request service.",
            });
        if (state.pullRequest === undefined) {
            const summary = await input.artifacts.read(
                IssueArtifactKind.ImplementationSummary,
            );
            checkSignal(context.signal);
            state.pullRequest = await openDraft(
                input,
                original.subject,
                summary,
            );
        }
    };

    /** Opens the delivery draft under a write-ahead intent; a landed draft is reused. */
    const openDraft = (
        input: WorkflowExecutorInput,
        title: string,
        summary: string,
    ): Promise<GitHubPullRequest> => {
        const { context } = input;
        const branch = context.targetBranch;
        const base = context.baseBranch!;
        return performGitHubIntent({
            artifacts: input.artifacts,
            intent: { kind: "pr-open", branch },
            ...(context.signal === undefined ? {} : { signal: context.signal }),
            recover: async () => {
                const found = await deliveryLookup?.lookupByBranch(
                    context.repository,
                    branch,
                    base,
                );
                return found?.state === "open" ? { value: found } : undefined;
            },
            mutate: () =>
                pullRequests!.openDraft({
                    repository: context.repository,
                    branch,
                    base,
                    title,
                    body: withDisclaimer(
                        `${summary}\n\nCloses #${context.issue.number}`,
                    ),
                }),
        });
    };

    /**
     * Fold every candidate commit back into the index so the checkout is the
     * checkpoint plus staged changes again for local recovery. Published
     * commits remain intact on the remote delivery branch. A no-op when no candidate exists.
     */
    const foldCandidates = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
    ): Promise<void> => {
        if (state.candidateSubjects.length === 0) return;
        await operations.squashCandidates(
            input.context.repositoryPath,
            checkpoint.sha,
        );
        state.head = checkpoint.sha;
        state.invariant = { branch: checkpoint.branch, head: checkpoint.sha };
        state.candidateSubjects.length = 0;
    };

    /** Marks the draft ready under an intent; a draft already ready is reused. */
    const markReady = (
        input: WorkflowExecutorInput,
        pullRequest: GitHubPullRequest,
    ): Promise<void> => {
        const { context } = input;
        return performGitHubIntent({
            artifacts: input.artifacts,
            intent: { kind: "pr-ready", pullRequest: pullRequest.number },
            ...(context.signal === undefined ? {} : { signal: context.signal }),
            recover: async () => {
                const found = await deliveryLookup?.lookupByBranch(
                    context.repository,
                    context.targetBranch,
                    context.baseBranch!,
                );
                return found?.number === pullRequest.number &&
                    (found.state === "merged" ||
                        (found.state === "open" && !found.draft))
                    ? { value: undefined }
                    : undefined;
            },
            mutate: () => pullRequests!.ready(context.repository, pullRequest),
        });
    };

    /** A branch pushed without its draft gets one before its review runs. */
    const openAdoptedDraft = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
        adoption: DeliveryAdoption | undefined,
    ): Promise<void> => {
        if (adoption === undefined || state.pullRequest !== undefined) return;
        const { context, artifacts } = input;
        const summary = artifacts.has(IssueArtifactKind.ImplementationSummary)
            ? await artifacts.read(IssueArtifactKind.ImplementationSummary)
            : `Resumes the delivery of issue #${context.issue.number}: ${context.issue.title}`;
        state.pullRequest = await openDraft(
            input,
            context.issue.title,
            summary,
        );
    };

    const requestReview = <Output>(
        input: WorkflowExecutorInput,
        state: ReviewState,
        request: {
            readonly role: "standards-reviewer" | "spec-reviewer";
            readonly title: string;
            readonly prompt: string;
            readonly schema: z.ZodType<Output>;
        },
    ) => {
        const { context } = input;
        return requestStructuredOutput(context.agent, {
            directory: context.repositoryPath,
            issue: context.issue.number,
            ...request,
            repositoryInvariant: state.invariant,
            verifyRepositoryInvariant: context.repositoryInvariant.verify,
            progress,
            progressStage: "review",
            progressIssue: issueProgress(input).issue,
            signal: context.signal,
        });
    };

    /**
     * When the range diff is too large for the prompt, write the commit log
     * and the whole diff to a git-excluded file the reviewers must read, and
     * remove it once both reviews end.
     */
    const withReviewEvidence = async <Result>(
        input: WorkflowExecutorInput,
        state: ReviewState,
        rangeDiff: string,
        run: (evidencePath: string | undefined) => Promise<Result>,
    ): Promise<Result> => {
        if (
            reviewEvidence === undefined ||
            rangeDiff.length <= PROMPT_DIFF_LIMIT
        ) {
            return await run(undefined);
        }
        const file = await reviewEvidence.publish({
            repositoryPath: input.context.repositoryPath,
            name: "candidate-diff.txt",
            contents: [
                "Commits, oldest first:",
                ...state.candidateSubjects.map((subject) => `- ${subject}`),
                "",
                rangeDiff,
            ].join("\n"),
        });
        try {
            return await run(file.path);
        } finally {
            await file.remove().catch(() => {});
        }
    };

    /** Both axes run in parallel; a failure waits for its sibling before it propagates. */
    const runBothReviews = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
        attempt: number,
        verificationEvidence: VerificationEvidence,
        previousReviews: ReadonlyArray<ReviewAttempt>,
    ) => {
        const { context } = input;
        const rangeDiff = await operations.readRangeDiff(
            context.repositoryPath,
            checkpoint.sha,
            state.head,
        );
        const prompt = (evidencePath: string | undefined) => ({
            issue: context.issue,
            repositoryPath: context.repositoryPath,
            targetBranch: context.targetBranch,
            fixedPoint: checkpoint.sha,
            candidateSha: state.head,
            rangeDiff,
            commitSubjects: state.candidateSubjects,
            verification: verificationEvidence,
            previousReviews: previousReviews.map(({ decision }) => decision),
            skillsDirectory: skillLocation(
                context.agent.roles["standards-reviewer"].harness,
            ),
            ...(evidencePath === undefined ? {} : { evidencePath }),
        });
        const [standards, spec] = await withReviewEvidence(
            input,
            state,
            rangeDiff,
            async (evidencePath) =>
                await Promise.allSettled([
                    requestReview(input, state, {
                        role: "standards-reviewer",
                        title: `Review standards for issue #${context.issue.number} (attempt ${attempt})`,
                        prompt: buildStandardsReviewPrompt(
                            prompt(evidencePath),
                        ),
                        schema: standardsReviewSchema,
                    }),
                    requestReview(input, state, {
                        role: "spec-reviewer",
                        title: `Review spec for issue #${context.issue.number} (attempt ${attempt})`,
                        prompt: buildSpecReviewPrompt({
                            ...prompt(evidencePath),
                            skillsDirectory: skillLocation(
                                context.agent.roles["spec-reviewer"].harness,
                            ),
                        }),
                        schema: specReviewSchema,
                    }),
                ]),
        );
        if (standards.status === "rejected") throw standards.reason;
        if (spec.status === "rejected") throw spec.reason;
        return { standards: standards.value, spec: spec.value };
    };

    const runReviewAttempt = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
        attempt: number,
        verificationEvidence: VerificationEvidence,
        previousReviews: ReadonlyArray<ReviewAttempt>,
        checkpoint: IssueCheckpoint,
    ): Promise<ReviewAttempt | WorkflowExecutorResult> => {
        const { context } = input;
        if (await hasCandidateToPublish(input, state))
            await commitCandidate(input, checkpoint, state, attempt);
        const reviews = await stage(
            progress,
            input,
            "review",
            `Reviewing candidate commits on both axes (attempt ${attempt}/${reviewBudget(context)})...`,
            () =>
                runBothReviews(
                    input,
                    checkpoint,
                    state,
                    attempt,
                    verificationEvidence,
                    previousReviews,
                ),
            ({ standards, spec }) =>
                `Review ${attempt}/${reviewBudget(context)}: ${
                    combineReviews(standards.output, spec.output).verdict
                }.`,
            undefined,
            { attempt, maxAttempts: reviewBudget(context) },
        );
        const decision = combineReviews(
            reviews.standards.output,
            reviews.spec.output,
        );
        checkSignal(context.signal);
        const pullRequest = state.pullRequest!;
        const commitSha = state.head;
        await performGitHubIntent({
            artifacts: input.artifacts,
            intent: {
                kind: "pr-review",
                pullRequest: pullRequest.number,
                commitSha,
                round: attempt,
            },
            ...(context.signal === undefined ? {} : { signal: context.signal }),
            recover: async () =>
                (await pullRequests!.reviewPosted({
                    repository: context.repository,
                    pullRequest,
                    commitSha,
                    round: attempt,
                }))
                    ? { value: undefined }
                    : undefined,
            mutate: () =>
                pullRequests!.review({
                    repository: context.repository,
                    pullRequest,
                    commitSha,
                    body: `${withDisclaimer(
                        `round ${attempt}: ${decision.verdict === ReviewVerdict.Approved ? "approved" : "changes requested"}\n\n${decision.summary}`,
                    )}\n\n${reviewMarker({ round: attempt, commitSha })}`,
                    comments: decision.findings.flatMap((finding) =>
                        finding.file !== undefined && finding.line !== undefined
                            ? [
                                  {
                                      path: finding.file,
                                      line: finding.line,
                                      side: finding.side ?? "RIGHT",
                                      body: withDisclaimer(
                                          `[${finding.severity === "blocking" ? "blocking" : "non-blocking"}] ${finding.description}`,
                                      ),
                                  },
                              ]
                            : [],
                    ),
                }),
        });
        const signal = reviews.standards.handOff ?? reviews.spec.handOff;
        if (signal !== undefined)
            await foldCandidates(input, checkpoint, state);
        const routed = await routeSignal(input, signal, checkpoint);
        if (routed !== undefined) return routed;
        return {
            attempt,
            sessionID: `${reviews.standards.sessionID}+${reviews.spec.sessionID}`,
            stagedTreeSha: verificationEvidence.stagedTreeSha,
            verification: verificationEvidence,
            decision: combineReviews(
                reviews.standards.output,
                reviews.spec.output,
            ),
        };
    };

    const applyReviewFix = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
        review: ReviewAttempt,
        attempt: number,
    ): Promise<WorkflowExecutorResult | ReviewFixOutcome> => {
        const { context } = input;
        const currentDiff = await operations.readRangeDiff(
            context.repositoryPath,
            checkpoint.sha,
            state.head,
        );
        await stage(
            progress,
            input,
            "review-fix",
            `Addressing review findings (attempt ${attempt})...`,
            () =>
                runFix(context.agent, state.fix, {
                    directory: context.repositoryPath,
                    issue: context.issue.number,
                    title: `Address review for issue #${context.issue.number} (attempt ${attempt})`,
                    resumePrompt: buildReviewResumePrompt({
                        implementInvocation: skillInvocation(
                            state.fix.harness,
                            "implement",
                        ),
                        review: review.decision,
                    }),
                    onFreshSession: reportFreshFixer(input, "review-fix"),
                    freshPrompt: buildReviewFixPrompt({
                        issue: context.issue,
                        repositoryPath: context.repositoryPath,
                        targetBranch: context.targetBranch,
                        candidateDiff: currentDiff,
                        review: review.decision,
                        verification: review.verification,
                    }),
                    repositoryInvariant: state.invariant,
                    verifyRepositoryInvariant:
                        context.repositoryInvariant.verify,
                    progress,
                    progressStage: "review-fix",
                    progressIssue: issueProgress(input).issue,
                    signal: context.signal,
                }),
            "Review-fix agent finished; deterministic verification pending.",
            undefined,
            { attempt, maxAttempts: reviewBudget(context) },
        );
        checkSignal(context.signal);
        await stage(
            progress,
            input,
            "change-staging",
            `Restaging review-fix changes (attempt ${attempt})...`,
            () => operations.stageAll(context.repositoryPath),
            "Review-fix changes staged.",
            undefined,
            { attempt, maxAttempts: reviewBudget(context) },
        );
        if (await operations.hasStagedChanges(context.repositoryPath)) {
            return {
                status: "staged",
                unresolvedFindings: [],
            };
        }
        await progress.emit({
            ...issueProgress(input),
            stage: "review-fix",
            status: "failed",
            attempt,
            maxAttempts: reviewBudget(context),
            message: `Review fix attempt ${attempt} produced no changes.`,
        });
        return {
            kind: IssueExecutionOutcomeKind.Failed,
            message: `Review fix attempt ${attempt} produced no changes.`,
        } as const;
    };

    const exhaustReviews = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
        reviews: ReadonlyArray<ReviewAttempt>,
    ): Promise<WorkflowExecutorResult> => {
        const { context } = input;
        await foldCandidates(input, checkpoint, state);
        const exhausted = await recovery
            .handleReviewExhaustion({
                runId: context.runId,
                repository: context.repository,
                workspace: context.workspace,
                repositoryPath: context.repositoryPath,
                issue: context.issue,
                checkpoint,
                reviews,
                reviewRounds: reviewBudget(context),
                signal: context.signal,
            })
            .catch((cause: unknown) => {
                throw new ReviewRecoveryError({
                    message:
                        cause instanceof Error ? cause.message : String(cause),
                    cause,
                });
            });
        return {
            kind: IssueExecutionOutcomeKind.HandOff,
            diagnosticsPath: exhausted.diagnosticsPath,
            reason: HandOffReason.ImplementationExhausted,
            summary:
                "Review did not converge within the review iteration budget.",
            evidence: [
                `Preserved patch and ordered review diagnostics: ${exhausted.diagnosticsPath}`,
            ],
            questions: [
                "Review the preserved diagnostics and decide whether to finish the change or split the issue.",
            ],
        };
    };

    const handleReviewDecision = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
        review: ReviewAttempt,
        reviews: ReadonlyArray<ReviewAttempt>,
        attempt: number,
        isRepeated: boolean,
    ): Promise<WorkflowExecutorResult | undefined> => {
        if (isRepeated) {
            return {
                kind: IssueExecutionOutcomeKind.Failed,
                message:
                    "Review repeated the same blocking findings after a verified fix; stopping instead of looping.",
            };
        }
        if (attempt === reviewBudget(input.context)) {
            return await exhaustReviews(input, checkpoint, state, reviews);
        }
        const fixOutcome = await applyReviewFix(
            input,
            checkpoint,
            state,
            review,
            attempt,
        );
        return "kind" in fixOutcome ? fixOutcome : undefined;
    };

    const repairAutoDelivery = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
        reason: string,
        subject: string,
        attempt: number,
    ): Promise<WorkflowExecutorResult | undefined> => {
        if (attempt >= reviewBudget(input.context))
            return {
                kind: IssueExecutionOutcomeKind.Failed,
                message: `Auto delivery exhausted the review-round budget: ${reason} Pull request: ${state.pullRequest!.url}`,
                exhausted: true,
            };
        const { context } = input;
        const prompt = `Fix delivery of issue #${context.issue.number}: ${context.issue.title}\n${context.issue.body}\n${reason}\nInspect the repository and required-check logs. Make edits only; Ralphie commits and pushes.`;
        await runFix(context.agent, state.fix, {
            directory: context.repositoryPath,
            issue: context.issue.number,
            title: subject,
            resumePrompt: prompt,
            freshPrompt: prompt,
            onFreshSession: reportFreshFixer(input, "review-fix"),
            repositoryInvariant: state.invariant,
            verifyRepositoryInvariant: context.repositoryInvariant.verify,
            progress,
            progressStage: "review-fix",
            progressIssue: issueProgress(input).issue,
            signal: context.signal,
        });
        checkSignal(context.signal);
        await operations.stageAll(context.repositoryPath);
        if (!(await operations.hasStagedChanges(context.repositoryPath)))
            return {
                kind: IssueExecutionOutcomeKind.Failed,
                message: `${subject} produced no changes.`,
            };
        state.nextSubject = subject;
        state.baseMerge = subject === "Resolve base merge conflicts";
        return undefined;
    };

    const deliverAutomatically = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
        review: ReviewAttempt,
    ): Promise<WorkflowExecutorResult | undefined> => {
        const { context } = input;
        if (autoMerge === undefined)
            return {
                kind: IssueExecutionOutcomeKind.AwaitingMerge,
                pullRequestUrl: state.pullRequest!.url,
                pullRequestNumber: state.pullRequest!.number,
                commitSha: state.head,
                reviewCount: review.attempt,
            };
        const original = await input.artifacts.read(
            IssueArtifactKind.CommitMessageDecision,
        );
        const result = await makeAutoMergeService(
            autoMerge.github,
            autoMerge.clock,
        ).deliver({
            repository: context.repository,
            pullRequest: state.pullRequest!,
            record: intentRecorderFor(input.artifacts, context.signal),
            base: context.baseBranch!,
            headSha: state.head,
            message: {
                ...original,
                body: [original.body, `Ralphie-Run: ${context.runId}`]
                    .filter(Boolean)
                    .join("\n\n"),
            },
            ...(context.signal === undefined ? {} : { signal: context.signal }),
            syncBase: () =>
                autoMerge.baseMerge.merge({
                    repository: context.repository,
                    repositoryPath: context.repositoryPath,
                    branch: context.targetBranch,
                    base: context.baseBranch!,
                    expectedHead: state.head,
                }),
            publishBaseMerge: async () => {
                const verified = await ensureVerificationPassing(input, state);
                if (!("status" in verified))
                    throw new RalphieError({
                        message:
                            "Base merge failed deterministic verification.",
                    });
                state.nextSubject = `Merge ${context.baseBranch} into delivery branch`;
                state.baseMerge = true;
                await commitCandidate(
                    input,
                    { branch: context.targetBranch, sha: state.head },
                    state,
                    review.attempt,
                );
                return state.head;
            },
        });
        switch (result.kind) {
            case "merged":
                return {
                    kind: IssueExecutionOutcomeKind.Completed,
                    completion: "pushed-commit",
                    commitSha: result.commitSha,
                    reviewCount: review.attempt,
                };
            case "awaiting":
                return {
                    kind: IssueExecutionOutcomeKind.AwaitingMerge,
                    pullRequestUrl: state.pullRequest!.url,
                    pullRequestNumber: state.pullRequest!.number,
                    commitSha: state.head,
                    reviewCount: review.attempt,
                };
            case "external":
                return {
                    kind: IssueExecutionOutcomeKind.HandOff,
                    route: "hand-off",
                    reason: HandOffReason.NeedsHumanJudgment,
                    summary: "Delivery branch moved outside Ralphie.",
                    evidence: [state.pullRequest!.url],
                    questions: [
                        "Inspect the delivery branch and finish the pull request by hand.",
                    ],
                };
            case "fix":
                return repairAutoDelivery(
                    input,
                    state,
                    result.reason,
                    result.subject,
                    review.attempt,
                );
        }
    };

    const handleApprovedReview = async (
        input: WorkflowExecutorInput,
        state: ReviewState,
        review: ReviewAttempt,
    ): Promise<WorkflowExecutorResult | undefined> => {
        const final = await ensureVerificationPassing(input, state);
        if (!("status" in final)) return final;
        if (final.verification.stagedTreeSha !== review.stagedTreeSha) {
            if (review.attempt === reviewBudget(input.context))
                return {
                    kind: IssueExecutionOutcomeKind.Failed,
                    message:
                        "Verification repair changed the staged tree after the final review attempt; refusing delivery without another review.",
                };
            return undefined;
        }
        checkSignal(input.context.signal);
        await input.context.repositoryInvariant.verify(
            input.context.repositoryPath,
            state.invariant,
            input.context.signal,
        );
        await markReady(input, state.pullRequest!);
        if (input.context.merge !== "human")
            return deliverAutomatically(input, state, review);
        return {
            kind: IssueExecutionOutcomeKind.AwaitingMerge,
            pullRequestUrl: state.pullRequest!.url,
            pullRequestNumber: state.pullRequest!.number,
            commitSha: state.head,
            reviewCount: review.attempt,
        };
    };

    const finishReviewAttempt = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        state: ReviewState,
        review: ReviewAttempt,
        reviews: ReadonlyArray<ReviewAttempt>,
        attempt: number,
        isRepeated: boolean,
    ): Promise<WorkflowExecutorResult | undefined> =>
        review.decision.verdict === ReviewVerdict.Approved
            ? await handleApprovedReview(input, state, review)
            : await handleReviewDecision(
                  input,
                  checkpoint,
                  state,
                  review,
                  reviews,
                  attempt,
                  isRepeated,
              );

    const runReviewLoop = async (
        input: WorkflowExecutorInput,
        checkpoint: IssueCheckpoint,
        invariant: { readonly branch: string; readonly head: string },
        fix: FixSession,
        adoption?: DeliveryAdoption,
    ): Promise<WorkflowExecutorResult> => {
        const { context, artifacts } = input;
        const reviews: ReviewAttempt[] = [];
        const state = initialReviewState(checkpoint, invariant, fix, adoption);
        await openAdoptedDraft(input, state, adoption);
        const maxRounds = reviewBudget(context);
        for (let attempt = 1; attempt <= maxRounds; attempt += 1) {
            checkSignal(context.signal);
            const verification = await ensureVerificationPassing(input, state);
            if (!("status" in verification)) return verification;
            const review = await runReviewAttempt(
                input,
                state,
                attempt,
                verification.verification,
                reviews,
                checkpoint,
            );
            if ("kind" in review) return review;
            const isRepeated = sameBlockingFindings(reviews.at(-1), review);
            reviews.push(review);
            await artifacts.appendReview(review, context.signal);
            const outcome = await finishReviewAttempt(
                input,
                checkpoint,
                state,
                review,
                reviews,
                attempt,
                isRepeated,
            );
            if (outcome !== undefined) return outcome;
        }
        throw new RalphieError({
            message: "Implementation review loop ended unexpectedly.",
        });
    };

    return { run: runReviewLoop };
};