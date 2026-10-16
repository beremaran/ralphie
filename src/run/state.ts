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
import { IssueOrder, IssueSort } from "../github/domain.ts";
export const RUN_STATE_VERSION = 19 as const;

/**
 * `active` while the run is live (a crash leaves it so until the next start
 * finds the lock free), `interrupted` after Ctrl-C, SIGTERM or a failure that
 * stopped it mid-run (resumable), and `complete` once it has finished or End
 * ended it (terminal).
 */
export enum RunStateStatus {
    Active = "active",
    Interrupted = "interrupted",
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
 * How a run finished: `drained` when the queue ran out, `stopped` after a
 * graceful Stop, `ended` after End (the server) or when startup ended a run
 * that cannot resume (`reason` says why). Ctrl-C and SIGTERM interrupt a run
 * instead, so they leave no outcome.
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

/** The harness session a role last ran for an issue, by the harness's own id. */
const resumableSessionSchema = z.object({
    role: z.enum(HARNESS_ROLES),
    harnessSessionID: z.string().min(1),
});

/**
 * One issue in flight. `checkpoint` is the issue base it started from;
 * `worktreeHead` is its worktree's HEAD at the last save, which a resume
 * compares with the live worktree before it trusts the checkout.
 */
const inFlightIssueSchema = z.object({
    issueNumber: z.number().int().positive(),
    stage: z.string().min(1),
    checkpoint: z.object({
        branch: z.string().min(1),
        head: z.string().min(1),
    }),
    worktreeHead: z.string().min(1).optional(),
    sessions: z.array(resumableSessionSchema).readonly().optional(),
});

export type InFlightIssueRecord = z.infer<typeof inFlightIssueSchema>;

/**
 * The settings that shape the run itself (ADR-0010): intake, hand-off labels
 * and triage. A resumed run keeps the values it started with.
 */
const runSettingsSchema = z.object({
    issueFilters: z.object({
        labels: z.array(z.string()).readonly(),
        sort: z.enum(IssueSort),
        order: z.enum(IssueOrder),
    }),
    handOffLabels: z.object({
        "needs-info": z.string().min(1),
        "ready-for-human": z.string().min(1),
        replaces: z.array(z.string().min(1)).readonly(),
    }),
    triage: z
        .object({
            labels: z.record(z.string(), z.string().min(1)),
            requireLabels: z.array(z.string().min(1)).readonly(),
        })
        .optional(),
});

export type RunSettingsRecord = z.infer<typeof runSettingsSchema>;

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
    /**
     * Every issue in flight, in start order: its step and the state needed to
     * resume it. Absent or empty when nothing is in flight.
     */
    inFlight: z.array(inFlightIssueSchema).optional(),
    checkout: z
        .object({
            branch: z.string().min(1),
            head: z.string().min(1),
        })
        .optional(),
    /** The run-scoped settings the run started with; a resume reuses them. */
    runSettings: runSettingsSchema.optional(),
    /** A graceful stop was accepted; persisted so a resumed run finishes stopping. */
    stopRequested: z.boolean().optional(),
    /** Set once the run has finished (or was ended); absent while active or interrupted. */
    runOutcome: runOutcomeSchema.optional(),
    updatedAt: z.string().datetime(),
};

export const runStateSchema = z.object({
    version: z.literal(RUN_STATE_VERSION),
    ...runStateFields,
});

export type RunState = z.infer<typeof runStateSchema>;