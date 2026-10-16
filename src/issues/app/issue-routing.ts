import { GitHubDeliveryError } from "../../github/ports.ts";
import { type ProgressReporterService } from "../../progress/ports.ts";
import { RalphieError } from "../../shared/error.ts";
import {
    haltingFailure,
    isAbortedSession,
    isSessionFailure,
} from "../../agent/sessions.ts";
import {
    IssueArtifactKind,
    issueFreshnessFingerprint,
    type IssueArtifactStoreService,
} from "./artifacts.ts";
import type {
    IssueExecutionContext,
    IssueExecutionOutcome,
} from "./execution-model.ts";
import { haltCauseFor, IssueExecutionOutcomeKind } from "./execution-model.ts";
import type { ImplementationExecutorService } from "./implementation-executor.ts";
import { type HandOffRouterService } from "./hand-off.ts";

export type IssueExecutorService = {
    readonly execute: (
        context: IssueExecutionContext,
    ) => Promise<IssueExecutionOutcome>;
};

/** Resume hand-offs or implement an agent-ready issue. */
export const makeIssueExecutorService = (
    artifactStores: IssueArtifactStoreService,
    implementationExecutor: ImplementationExecutorService,
    progress?: ProgressReporterService,
    handOffRouter?: HandOffRouterService,
): IssueExecutorService => {
    const reuseHandOff = async (
        context: IssueExecutionContext,
        artifacts: Awaited<ReturnType<IssueArtifactStoreService["forIssue"]>>,
    ): Promise<IssueExecutionOutcome> => {
        await progress?.emit({
            issue: {
                number: context.issue.number,
                title: context.issue.title,
            },
            stage: "hand-off",
            status: "skipped",
            message: `Reusing the previous hand-off decision for #${context.issue.number}; the hand-off verification session was skipped.`,
            details: { agentWorkSkipped: true },
        });
        const { decision } = await artifacts.read(
            IssueArtifactKind.HandOffDecision,
        );
        const { disposition: _disposition, ...details } = decision;
        return {
            kind: IssueExecutionOutcomeKind.HandOff,
            ...details,
            artifactPath: context.runLayout.issueArtifactsPath(
                context.issue.number,
            ),
        };
    };

    const resumeHandOff = async (
        context: IssueExecutionContext,
        artifacts: Awaited<ReturnType<IssueArtifactStoreService["forIssue"]>>,
    ): Promise<IssueExecutionOutcome | undefined> => {
        if (!artifacts.has(IssueArtifactKind.PendingHandOff)) {
            return undefined;
        }
        if (handOffRouter === undefined) {
            throw new RalphieError({
                message:
                    "A pending hand-off requires the verifier/router service.",
            });
        }
        return await handOffRouter.route({ context, artifacts });
    };

    const executeIssue = async (
        context: IssueExecutionContext,
        artifacts: Awaited<ReturnType<IssueArtifactStoreService["forIssue"]>>,
    ): Promise<IssueExecutionOutcome> => {
        await artifacts.invalidateStaleIssueDecisions(
            issueFreshnessFingerprint(context.issue),
            context.signal,
        );
        const resumed = await resumeHandOff(context, artifacts);
        if (resumed !== undefined) return resumed;
        if (artifacts.has(IssueArtifactKind.HandOffDecision)) {
            return await reuseHandOff(context, artifacts);
        }
        const input = { context, artifacts };
        return await implementationExecutor.execute(input);
    };

    /**
     * The stall guard absorbs environmental faults (ADR-0007) before an
     * executor sees them. Should one reach here anyway, the issue is deferred
     * untouched: no hand-off, no label or comment changes, no attempt used.
     */
    const deferredOutcome = (
        context: IssueExecutionContext,
        error: RalphieError,
    ): IssueExecutionOutcome | undefined => {
        if (
            error instanceof GitHubDeliveryError &&
            context.signal?.aborted !== true
        ) {
            return {
                kind: IssueExecutionOutcomeKind.Deferred,
                reason: error.message,
                cause: "transient",
            };
        }
        const failure = haltingFailure(error);
        if (failure === undefined || context.signal?.aborted === true) {
            return undefined;
        }
        return {
            kind: IssueExecutionOutcomeKind.Deferred,
            reason: error.message,
            cause: haltCauseFor(failure.kind),
            ...(failure.resetHint === undefined
                ? {}
                : { resetHint: failure.resetHint }),
        };
    };

    /**
     * A failed agent session (harness error, timeout, invalid result) is a
     * human's problem and becomes a ready-for-human hand-off so the issue does
     * not re-enter the queue unchanged. Checkout and GitHub infrastructure
     * errors, and any failure after a user stop, stay Failed so the next run
     * retries.
     */
    const failOrHandOff = async (
        context: IssueExecutionContext,
        error: RalphieError,
        pendingHandOff: boolean,
    ): Promise<IssueExecutionOutcome> => {
        const failed = {
            kind: IssueExecutionOutcomeKind.Failed,
            message: error.message,
        } as const;
        if (
            handOffRouter === undefined ||
            pendingHandOff ||
            context.signal?.aborted === true ||
            !isSessionFailure(error) ||
            isAbortedSession(error)
        ) {
            return failed;
        }
        try {
            return await handOffRouter.handOffSessionFailure({
                context,
                message: error.message,
            });
        } catch {
            return failed;
        }
    };

    return {
        execute: async (context) => {
            let artifacts:
                | Awaited<ReturnType<IssueArtifactStoreService["forIssue"]>>
                | undefined;
            try {
                artifacts = await artifactStores.forIssue(
                    context.issue.number,
                    { repository: context.repository },
                    context.signal,
                );
                return await executeIssue(context, artifacts);
            } catch (error) {
                if (error instanceof RalphieError) {
                    const deferred = deferredOutcome(context, error);
                    if (deferred !== undefined) return deferred;
                    return await failOrHandOff(
                        context,
                        error,
                        artifacts?.has(IssueArtifactKind.PendingHandOff) ===
                            true,
                    );
                }
                throw error;
            }
        },
    };
};