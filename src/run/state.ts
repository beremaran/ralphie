import { z } from "zod";

import { HARNESS_ROLES } from "../harness/ports.ts";
import {
    HALT_CAUSES,
    IssueExecutionOutcomeKind,
} from "../issues/app/execution-model.ts";
import {
    HandOffReason,
    nonBlankStringSchema,
} from "../issues/domain/decisions.ts";
export const RUN_STATE_VERSION = 18 as const;

export enum RunStateStatus {
    Active = "active",
    Complete = "complete",
}

const issueSchema = z.object({
    number: z.number().int().positive(),
    title: z.string(),
    url: z.string(),
    body: z.string().nullable(),
    labels: z.array(z.string()),
    state: z.enum(["open", "closed"]).optional(),
    updatedAt: z.string().datetime().optional(),
    comments: z
        .array(
            z.object({
                id: z.number().int().positive(),
                body: z.string(),
                updatedAt: z.string().datetime(),
            }),
        )
        .readonly()
        .optional(),
    commentCount: z.number().int().nonnegative().optional(),
    commentVersion: z.string().min(1).optional(),
});

const handOffOutcomeSchema = z.union([
    z
        .object({
            kind: z.literal(IssueExecutionOutcomeKind.HandOff),
            reason: z.enum(HandOffReason),
            summary: nonBlankStringSchema,
            evidence: z.array(nonBlankStringSchema).min(1),
            questions: z.array(nonBlankStringSchema).min(1),
            artifactPath: z.string().min(1),
            route: z.literal("hand-off").optional(),
        })
        .strict(),
    z
        .object({
            kind: z.literal(IssueExecutionOutcomeKind.HandOff),
            reason: z.enum(HandOffReason),
            summary: nonBlankStringSchema,
            evidence: z.array(nonBlankStringSchema).min(1),
            questions: z.array(nonBlankStringSchema).min(1),
            diagnosticsPath: z.string().min(1),
            route: z.literal("hand-off").optional(),
        })
        .strict(),
    z
        .object({
            kind: z.literal(IssueExecutionOutcomeKind.HandOff),
            reason: z.enum(HandOffReason),
            summary: nonBlankStringSchema,
            evidence: z.array(nonBlankStringSchema).min(1),
            questions: z.array(nonBlankStringSchema).min(1),
            route: z.literal("hand-off"),
        })
        .strict(),
]);

const currentOutcomeSchema = z.union([
    z.object({
        kind: z.literal(IssueExecutionOutcomeKind.AwaitingMerge),
        pullRequestUrl: z.string().min(1),
        pullRequestNumber: z.number().int().positive(),
        commitSha: z.string().min(1),
        reviewCount: z.number().int().positive(),
    }),
    z.object({
        kind: z.literal(IssueExecutionOutcomeKind.Completed),
        completion: z.literal("pushed-commit"),
        commitSha: z.string().min(1),
        reviewCount: z.number().int().positive().optional(),
    }),
    z.object({
        kind: z.literal(IssueExecutionOutcomeKind.Completed),
        completion: z.literal("already-resolved"),
        resolutionSummary: z.string().min(1),
        evidence: z.array(z.string().min(1)).min(1),
    }),
    handOffOutcomeSchema,
    z
        .object({
            kind: z.literal(IssueExecutionOutcomeKind.Skipped),
            reason: z.string().min(1),
        })
        .strict(),
    z.object({
        kind: z.literal(IssueExecutionOutcomeKind.Deferred),
        reason: z.string().min(1),
        cause: z.enum(HALT_CAUSES),
        resetHint: z.string().min(1).optional(),
    }),
    z.object({
        kind: z.literal(IssueExecutionOutcomeKind.Failed),
        message: z.string().min(1),
    }),
    z
        .object({
            kind: z.literal(IssueExecutionOutcomeKind.Interrupted),
            reason: z.string().min(1).optional(),
        })
        .strict(),
]);

const outcomeSchema = z.preprocess((value) => {
    if (
        typeof value === "object" &&
        value !== null &&
        "kind" in value &&
        value.kind === "escalated"
    ) {
        return {
            kind: "skipped",
            reason: "Previously escalated by an earlier Ralphie run.",
        };
    }
    if (
        typeof value === "object" &&
        value !== null &&
        "kind" in value &&
        value.kind === "decomposed"
    ) {
        return {
            kind: "skipped",
            reason: "Previously decomposed by an earlier Ralphie run.",
        };
    }
    if (
        typeof value === "object" &&
        value !== null &&
        "reason" in value &&
        value.reason === "decomposition_limit_reached"
    ) {
        return { ...value, reason: "implementation_exhausted" };
    }
    if (
        typeof value === "object" &&
        value !== null &&
        "kind" in value &&
        value.kind === IssueExecutionOutcomeKind.Completed &&
        !("completion" in value) &&
        "commitSha" in value
    ) {
        return {
            ...value,
            completion: "pushed-commit",
        };
    }
    return value;
}, currentOutcomeSchema);

const migrateSavedRoles = (value: unknown): unknown => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return value;
    }
    const {
        preflight,
        decomposer: _decomposer,
        ...roles
    } = value as Record<string, unknown>;
    if (preflight === undefined) return roles;
    return {
        ...roles,
        "hand-off-verifier":
            "hand-off-verifier" in roles
                ? roles["hand-off-verifier"]
                : preflight,
    };
};

/**
 * How a run ended: `drained` when the queue ran out, `stopped` after a
 * graceful stop, `ended` after End (Ctrl-C, SIGTERM or the server).
 */
export const runOutcomeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("drained") }).strict(),
    z.object({ kind: z.literal("stopped") }).strict(),
    z
        .object({
            kind: z.literal("ended"),
            reason: z.string().min(1).optional(),
        })
        .strict(),
]);

export type RunOutcome = z.infer<typeof runOutcomeSchema>;

const roleAssignmentsSchema = z.preprocess(
    migrateSavedRoles,
    z.record(
        z.enum(HARNESS_ROLES),
        z.object({
            harness: z.string().min(1),
            approval: z.enum(["safe", "yolo"]).optional(),
            model: z.string().min(1).optional(),
            effort: z.string().min(1).optional(),
        }),
    ),
);

/**
 * The issue-scoped settings an issue ran with, as resolved values (ADR-0010).
 * Every field is optional so an issue with defaults still saves its record.
 */
const issueSettingsSchema = z.object({
    merge: z.enum(["auto", "human"]).optional(),
    roles: roleAssignmentsSchema,
    sessionLimits: z
        .object({
            editTimeoutMs: z.number().int().positive(),
            readOnlyTimeoutMs: z.number().int().positive(),
            maxBudgetUsd: z.number().positive().optional(),
        })
        .optional(),
    verificationCommands: z.array(z.string().min(1)).optional(),
    implementationAttempts: z.number().int().positive().optional(),
    reviewRounds: z.number().int().positive().optional(),
    verificationFixes: z.number().int().positive().optional(),
    skillsDirectory: z.string().min(1).optional(),
});

export type IssueSettingsRecord = z.infer<typeof issueSettingsSchema>;

const runStateFields = {
    status: z.enum(RunStateStatus),
    runId: z.string().min(1),
    repository: z.string().min(1),
    branch: z.string().min(1),
    /** The harness assignment of every role at run start; each issue saves its own below. */
    roles: roleAssignmentsSchema,
    /**
     * The issue-scoped settings each issue started with, in start order. The
     * last entry is the most recent start, which the next start diffs against.
     */
    issueSettings: z
        .array(
            z.object({
                issueNumber: z.number().int().positive(),
                settings: issueSettingsSchema,
            }),
        )
        .optional(),
    queue: z.object({
        pending: z.array(issueSchema),
        completedIssueNumbers: z.array(z.number().int().positive()),
        processedCount: z.number().int().nonnegative(),
    }),
    outcomes: z.array(
        z.object({
            issueNumber: z.number().int().positive(),
            outcome: outcomeSchema,
        }),
    ),
    /** Active issue stage for progress reporting, when known. */
    activeIssue: z
        .object({
            issueNumber: z.number().int().positive(),
            stage: z.string().min(1),
        })
        .optional(),
    checkout: z
        .object({
            branch: z.string().min(1),
            head: z.string().min(1),
        })
        .optional(),
    /** A graceful stop was accepted; persisted so a resumed run finishes stopping. */
    stopRequested: z.boolean().optional(),
    /** Set once the run has finished; absent while active or interrupted. */
    runOutcome: runOutcomeSchema.optional(),
    updatedAt: z.string().datetime(),
};

export const runStateSchema = z.object({
    version: z.literal(RUN_STATE_VERSION),
    ...runStateFields,
});

export type RunState = z.infer<typeof runStateSchema>;