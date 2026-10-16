import { z } from "zod";

/**
 * A GitHub mutation recorded before it is sent (ADR-0009). Resume uses the
 * recorded intent to tell whether the mutation landed before it repeats it.
 */
export const gitHubIntentSchema = z.discriminatedUnion("kind", [
    z
        .object({
            kind: z.literal("pr-open"),
            branch: z.string().min(1),
        })
        .strict(),
    z
        .object({
            kind: z.literal("pr-review"),
            pullRequest: z.number().int().positive(),
            commitSha: z.string().min(1),
            round: z.number().int().positive(),
        })
        .strict(),
    z
        .object({
            kind: z.literal("pr-ready"),
            pullRequest: z.number().int().positive(),
        })
        .strict(),
    z
        .object({
            kind: z.literal("pr-merge"),
            pullRequest: z.number().int().positive(),
            headSha: z.string().min(1),
        })
        .strict(),
    z
        .object({
            kind: z.literal("pr-auto-merge"),
            pullRequest: z.number().int().positive(),
            headSha: z.string().min(1),
        })
        .strict(),
    z
        .object({
            kind: z.literal("issue-close"),
            issueNumber: z.number().int().positive(),
            reason: z.enum(["completed", "not_planned", "duplicate"]),
        })
        .strict(),
    z
        .object({
            kind: z.literal("hand-off"),
            issueNumber: z.number().int().positive(),
            label: z.string().min(1),
        })
        .strict(),
]);

export type GitHubIntent = z.infer<typeof gitHubIntentSchema>;

/** Two intents name the same mutation when every field matches. */
export const sameGitHubIntent = (
    left: GitHubIntent,
    right: GitHubIntent,
): boolean => JSON.stringify(left) === JSON.stringify(right);

/**
 * The hidden marker a review carries, so resume can tell a posted review from
 * one that was never sent. It names the pull request round and the head.
 */
export const reviewMarker = (input: {
    readonly round: number;
    readonly commitSha: string;
}): string =>
    `<!-- ralphie:review round=${input.round} commit=${input.commitSha} -->`;