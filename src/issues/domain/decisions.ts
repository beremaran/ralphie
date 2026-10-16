import { z } from "zod";

export enum ReviewVerdict {
    Approved = "approved",
    ChangesRequested = "changes_requested",
}

export enum ReviewFindingSeverity {
    Blocking = "blocking",
    NonBlocking = "non_blocking",
}

export enum IssueResolutionStatus {
    Resolved = "resolved",
    Unresolved = "unresolved",
}

export enum HandOffReason {
    AlreadyResolved = "already_resolved",
    OutdatedPremise = "outdated_premise",
    ConflictingRequirements = "conflicting_requirements",
    MissingInformation = "missing_information",
    ExternalDependency = "external_dependency",
    CannotReproduce = "cannot_reproduce",
    ImplementationExhausted = "implementation_exhausted",
    /** A judgment call, design decision or manual step only a human can make. */
    NeedsHumanJudgment = "needs_human_judgment",
}

export enum HandOffDisposition {
    Actionable = "actionable",
    AlreadyResolved = "already_resolved",
    HandOff = "hand_off",
}

export const reviewDecisionSchema = z
    .object({
        verdict: z.enum(ReviewVerdict),
        summary: z.string().min(1),
        findings: z.array(
            z.object({
                severity: z.enum(ReviewFindingSeverity),
                description: z.string().min(1),
                file: z.string().min(1).optional(),
                line: z.number().int().positive().optional(),
                side: z.enum(["LEFT", "RIGHT"]).optional(),
            }),
        ),
    })
    .superRefine((decision, context) => {
        const hasBlockingFinding = decision.findings.some(
            (finding) => finding.severity === ReviewFindingSeverity.Blocking,
        );
        if (decision.verdict === ReviewVerdict.Approved && hasBlockingFinding) {
            context.addIssue({
                code: "custom",
                message: "An approved review cannot contain blocking findings.",
                path: ["findings"],
            });
        }
        if (
            decision.verdict === ReviewVerdict.ChangesRequested &&
            !hasBlockingFinding
        ) {
            context.addIssue({
                code: "custom",
                message: "A changes-requested review needs a blocking finding.",
                path: ["findings"],
            });
        }
    });

export type ReviewDecision = z.infer<typeof reviewDecisionSchema>;

export const nonBlankStringSchema = z
    .string()
    .refine((value) => value.trim().length > 0, {
        message: "Expected a non-blank string.",
    });

export const issueResolutionDecisionSchema = z.object({
    status: z.enum(IssueResolutionStatus),
    summary: nonBlankStringSchema,
    evidence: z.array(nonBlankStringSchema).min(1),
});

/** Shared contract for every fresh, read-only resolution verification. */
export const resolutionVerificationDecisionSchema =
    issueResolutionDecisionSchema;

export type IssueResolutionDecision = z.infer<
    typeof issueResolutionDecisionSchema
>;
export type ResolutionVerificationDecision = IssueResolutionDecision;

const actionableVerificationSchema = z.object({
    disposition: z.literal(HandOffDisposition.Actionable),
});

const alreadyResolvedDecisionSchema = z.object({
    disposition: z.literal(HandOffDisposition.AlreadyResolved),
});

export const handOffDecisionSchema = z
    .object({
        disposition: z.literal(HandOffDisposition.HandOff),
        reason: z.enum(HandOffReason),
        summary: nonBlankStringSchema,
        evidence: z.array(nonBlankStringSchema).min(1),
        questions: z.array(nonBlankStringSchema).min(1),
    })
    .strict();

export const handOffVerificationSchema = z.discriminatedUnion("disposition", [
    actionableVerificationSchema,
    alreadyResolvedDecisionSchema,
    handOffDecisionSchema,
]);

export type HandOffVerification = z.infer<typeof handOffVerificationSchema>;
export type HandOffDecision = Omit<
    z.infer<typeof handOffDecisionSchema>,
    "evidence" | "questions"
> & {
    readonly evidence: ReadonlyArray<string>;
    readonly questions: ReadonlyArray<string>;
};

export const commitMessageDecisionSchema = z.object({
    subject: z.string().min(1).max(72),
    body: z.string().min(1).optional(),
});

export type CommitMessageDecision = z.infer<typeof commitMessageDecisionSchema>;