import { z } from "zod";

import { IssueOrder, IssueSort } from "../github/domain.ts";
import { HARNESS_NAMES } from "../harness/ports.ts";
import {
    TRIAGE_ROLES,
    type TriageLabels,
} from "../issues/domain/triage-roles.ts";
import {
    DEFAULT_IMPLEMENTATION_ATTEMPTS,
    MAX_REVIEW_ROUNDS,
    REVIEW_ITERATION_LIMIT,
} from "../issues/domain/stage.ts";

export const DEFAULT_WORKSPACE = "~/.ralphie";

const DEFAULT_MAX_ISSUES_IN_FLIGHT = 4;
const DEFAULT_CONCURRENCY = 1;
const DEFAULT_HISTORY_KEEP = 20;
const MERGE_MODES = ["auto", "human"] as const;

/** Minutes one session may run in a role that edits the checkout. */
export const DEFAULT_EDIT_SESSION_TIMEOUT_MINUTES = 60;

/** Minutes one session may run in a read-only role. */
export const DEFAULT_READ_ONLY_SESSION_TIMEOUT_MINUTES = 15;

const INTAKE_SORTS = [
    "created",
    "created:asc",
    "created:desc",
    "updated",
    "updated:asc",
    "updated:desc",
    "comments",
    "comments:asc",
    "comments:desc",
] as const;

const nonEmptyString = z.string().trim().min(1);
const positiveInteger = z.number().int().positive();

const intakeSchema = z.strictObject({
    requireLabels: z.array(nonEmptyString).default([]),
    sort: z.enum(INTAKE_SORTS).default("created:asc"),
});

/** AFK triage of issues that are not agent-ready yet. Opt-in. */
const triageSchema = z.strictObject({
    enabled: z.boolean().default(false),
});

/** A strict object with one entry per name, so the keys track the list. */
const keyedBy = <Key extends string, Schema extends z.ZodType>(
    keys: ReadonlyArray<Key>,
    schemaFor: (key: Key) => Schema,
) =>
    z.strictObject(
        Object.fromEntries(keys.map((key) => [key, schemaFor(key)])) as Record<
            Key,
            Schema
        >,
    );

/** Each triage role's label defaults to the role's own name. */
const labelsSchema = keyedBy(TRIAGE_ROLES, (role) =>
    nonEmptyString.default(role),
);

const sessionTimeoutSchema = z.strictObject({
    edit: positiveInteger.default(DEFAULT_EDIT_SESSION_TIMEOUT_MINUTES),
    readOnly: positiveInteger.default(
        DEFAULT_READ_ONLY_SESSION_TIMEOUT_MINUTES,
    ),
});

/** Where the skills injected into sessions come from. */
const skillsSchema = z.strictObject({
    dir: nonEmptyString.optional(),
});

const limitsSchema = z.strictObject({
    sessionTimeoutMinutes: sessionTimeoutSchema.prefault({}),
    maxBudgetUsd: z.number().positive().optional(),
    implementationAttempts: positiveInteger.default(
        DEFAULT_IMPLEMENTATION_ATTEMPTS,
    ),
    // Capped because review attempts are persisted and recovery validates
    // them against the same bound; verification fixes are never persisted.
    reviewRounds: positiveInteger
        .max(MAX_REVIEW_ROUNDS)
        .default(REVIEW_ITERATION_LIMIT),
    verificationFixes: positiveInteger.default(REVIEW_ITERATION_LIMIT),
});

const harnessNameSchema = z.enum(HARNESS_NAMES);

/** `safe` runs editing roles under the harness's own approval or sandbox. */
const approvalSchema = z.enum(["safe", "yolo"]);

/** Model and reasoning effort for the sessions a harness runs. */
const harnessSettingsSchema = z.strictObject({
    model: nonEmptyString.optional(),
    effort: nonEmptyString.optional(),
    approval: approvalSchema.optional(),
    /** Opt in to a harness whose adapter is not verified live yet. */
    experimental: z.boolean().optional(),
});

const harnessesSchema = keyedBy(HARNESS_NAMES, () =>
    harnessSettingsSchema.optional(),
);

/** A role runs on a harness, optionally with its own model and effort. */
const roleAssignmentSchema = z.union([
    harnessNameSchema,
    z.strictObject({
        harness: harnessNameSchema,
        model: nonEmptyString.optional(),
        effort: nonEmptyString.optional(),
    }),
]);

const rolesSchema = z.strictObject({
    default: roleAssignmentSchema.optional(),
    reviewer: roleAssignmentSchema.optional(),
    triager: roleAssignmentSchema.optional(),
    "hand-off-verifier": roleAssignmentSchema.optional(),
    implementer: roleAssignmentSchema.optional(),
    fixer: roleAssignmentSchema.optional(),
    "standards-reviewer": roleAssignmentSchema.optional(),
    "spec-reviewer": roleAssignmentSchema.optional(),
    "resolution-verifier": roleAssignmentSchema.optional(),
});

const historySchema = z.strictObject({
    autoCleanup: z.boolean().default(true),
    keep: positiveInteger.default(DEFAULT_HISTORY_KEEP),
});

/** Keys that either `config.yaml` or a repository file may set. */
const overridableSettings = {
    approval: approvalSchema.default("safe"),
    harnesses: harnessesSchema.prefault({}),
    roles: rolesSchema.prefault({}),
    intake: intakeSchema.prefault({}),
    triage: triageSchema.prefault({}),
    labels: labelsSchema.prefault({}),
    skills: skillsSchema.prefault({}),
    limits: limitsSchema.prefault({}),
    history: historySchema.prefault({}),
};

/** Keys that only `config.yaml` may set. */
const globalOnlySettings = {
    workspace: nonEmptyString.default(DEFAULT_WORKSPACE),
    maxIssuesInFlight: positiveInteger.default(DEFAULT_MAX_ISSUES_IN_FLIGHT),
};

/** Keys that only a repository file may set. */
const repositoryOnlySettings = {
    branch: nonEmptyString.optional(),
    verify: z.array(nonEmptyString).default([]),
    merge: z.enum(MERGE_MODES).default("auto"),
    concurrency: positiveInteger.default(DEFAULT_CONCURRENCY),
};

/** `config.yaml`: global keys plus the overridable ones. */
export const configFileSchema = z.strictObject({
    ...globalOnlySettings,
    ...overridableSettings,
});

/** `repos/<owner>/<repo>.yaml`: repository keys plus the overridable ones. */
export const repositoryFileSchema = z.strictObject({
    ...repositoryOnlySettings,
    ...overridableSettings,
});

const mergedSettingsSchema = z.strictObject({
    ...globalOnlySettings,
    ...repositoryOnlySettings,
    ...overridableSettings,
});

const refineLabels = (labels: TriageLabels, context: z.RefinementCtx): void => {
    const roles = new Map<string, string>();
    for (const role of TRIAGE_ROLES) {
        const label = labels[role].toLowerCase();
        const other = roles.get(label);
        if (other !== undefined) {
            context.addIssue({
                code: "custom",
                path: ["labels", role],
                message: `uses the same label as ${other}`,
            });
        }
        roles.set(label, role);
    }
};

/** The effective settings for one repository, with every default applied. */
export const repositorySettingsSchema = mergedSettingsSchema.superRefine(
    (settings, context) => {
        refineLabels(settings.labels, context);
    },
);

export type RepositorySettings = z.output<typeof repositorySettingsSchema>;

/** Split an `intake.sort` value into the GitHub sort field and direction. */
export const intakeOrdering = (
    sort: RepositorySettings["intake"]["sort"],
): { readonly sort: IssueSort; readonly order: IssueOrder } => {
    const [field, order = IssueOrder.Ascending] = sort.split(":");
    return {
        sort: z.enum(IssueSort).parse(field),
        order: z.enum(IssueOrder).parse(order),
    };
};