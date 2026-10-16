import { RalphieError } from "../shared/error.ts";
import type { GitHubIssue, IssueFilters } from "./domain.ts";

/** Outbound port for authenticating against GitHub exactly once per run. */
export type GitHubConnectionService = {
    readonly connect: () => Promise<void>;
};

/** Outbound port for the user that `gh` is authenticated as. */
export type GitHubViewerService = {
    readonly login: () => Promise<string>;
};

export type GitHubIssuesService = {
    readonly listOpen: (
        repository: string,
        filters: IssueFilters,
    ) => Promise<ReadonlyArray<GitHubIssue>>;
    readonly refresh: (
        repository: string,
        issueNumber: number,
    ) => Promise<GitHubIssue>;
};

/** Reasons accepted by GitHub when closing an issue. */
export type GitHubIssueCloseReason = "completed" | "not_planned" | "duplicate";

export const GitHubMutationRecoveryOutcome = "recovery-required" as const;
export type GitHubMutationRecoveryOutcome =
    typeof GitHubMutationRecoveryOutcome;

/** A mutation may have reached GitHub even though its response was lost. */
export class GitHubMutationRecoveryError extends RalphieError {
    readonly outcome = GitHubMutationRecoveryOutcome;
    readonly operation: string;

    constructor(input: {
        readonly message: string;
        readonly operation: string;
        readonly cause?: unknown;
    }) {
        super(input);
        this.name = "GitHubMutationRecoveryError";
        this.operation = input.operation;
    }
}

export type GitHubIssueMutationService = {
    readonly close: (
        repository: string,
        issueNumber: number,
        reason: GitHubIssueCloseReason,
    ) => Promise<GitHubIssue>;
};

export type GitHubIssueRelationshipService = {
    /** List the native sub-issues currently attached to an issue. */
    readonly listSubIssues: (
        repository: string,
        issueNumber: number,
    ) => Promise<ReadonlyArray<GitHubIssue>>;
    /** List the native issues blocking the given issue. */
    readonly listBlockedBy: (
        repository: string,
        issueNumber: number,
    ) => Promise<ReadonlyArray<GitHubIssue>>;
};

export type GitHubHandOffInput = {
    /** The full comment text; it already starts with the AI disclaimer. */
    readonly body: string;
    /** The triage state label the issue moves to. */
    readonly label: string;
    /** Every triage state label; all but `label` are removed from the issue. */
    readonly replaceLabels: ReadonlyArray<string>;
};

export type GitHubHandOffResult = {
    readonly comment: "created" | "updated" | "unchanged";
    /** The posted comment's id, so callers can link it exactly. */
    readonly commentId: number;
};

export type GitHubHandOffService = {
    /**
     * Post the hand-off comment (once per issue, updated when it changed) and
     * replace the issue's triage state label.
     */
    readonly handOff: (
        repository: string,
        issueNumber: number,
        input: GitHubHandOffInput,
    ) => Promise<GitHubHandOffResult>;
};

export type GitHubTriageCommentResult = {
    readonly comment: "created" | "unchanged";
};

/** Posts the comments and label moves AFK triage decides on. */
export type GitHubTriageService = {
    /**
     * Post the Agent Brief as a new comment (a repeat of the same text is a
     * no-op, so a restart never duplicates it) and move the issue to the
     * ready-for-agent state label. `input.body` already starts with the AI
     * disclaimer.
     */
    readonly promote: (
        repository: string,
        issueNumber: number,
        input: GitHubHandOffInput,
    ) => Promise<GitHubTriageCommentResult>;
    /**
     * Post the comment that points to where a request already lives, once.
     * The caller closes the issue afterwards.
     */
    readonly explainImplemented: (
        repository: string,
        issueNumber: number,
        body: string,
    ) => Promise<GitHubTriageCommentResult>;
};
export type GitHubPullRequest = {
    readonly number: number;
    readonly url: string;
    readonly nodeId: string;
};

export type GitHubPullRequestService = {
    readonly openDraft: (input: {
        readonly repository: string;
        readonly branch: string;
        readonly base: string;
        readonly title: string;
        readonly body: string;
    }) => Promise<GitHubPullRequest>;
    readonly review: (input: {
        readonly repository: string;
        readonly pullRequest: GitHubPullRequest;
        readonly commitSha: string;
        readonly body: string;
        readonly comments: ReadonlyArray<{
            readonly path: string;
            readonly line: number;
            readonly side: "LEFT" | "RIGHT";
            readonly body: string;
        }>;
    }) => Promise<void>;
    readonly ready: (
        repository: string,
        pullRequest: GitHubPullRequest,
    ) => Promise<void>;
    /** Whether a review for this round and head was already posted (ADR-0009). */
    readonly reviewPosted: (input: {
        readonly repository: string;
        readonly pullRequest: GitHubPullRequest;
        readonly commitSha: string;
        readonly round: number;
    }) => Promise<boolean>;
};

/** Delivery state re-read from GitHub before an issue is scheduled. */
export type GitHubDeliveryPullRequest = GitHubPullRequest & {
    readonly state: "open" | "closed" | "merged";
    readonly draft: boolean;
    readonly headSha: string;
};

export type GitHubDeliveryLookupService = {
    readonly lookupByBranch: (
        repository: string,
        branch: string,
        base?: string,
    ) => Promise<GitHubDeliveryPullRequest | undefined>;
};
/** Resolve the canonical owner/repository spelling without mutating GitHub. */
export type GitHubRepositoryService = {
    readonly resolve: (repository: string) => Promise<string>;
};

/** Required checks and merge mutations for an approved delivery pull request. */
export type GitHubMergeService = {
    readonly read: (
        repository: string,
        pullRequest: GitHubPullRequest,
        base: string,
    ) => Promise<{
        readonly headSha: string;
        readonly mergedSha: string | undefined;
        readonly contained: boolean;
    }>;
    readonly requiredChecks: (
        repository: string,
        pullRequest: GitHubPullRequest,
        headSha: string,
        base: string,
    ) => Promise<{
        readonly state: "passed" | "pending" | "failed";
        readonly failures: ReadonlyArray<string>;
    }>;
    readonly merge: (
        repository: string,
        pullRequest: GitHubPullRequest,
        headSha: string,
        message: { readonly subject: string; readonly body?: string },
    ) => Promise<"merged" | "policy-blocked" | "head-moved">;
    readonly enableAutoMerge: (
        repository: string,
        pullRequest: GitHubPullRequest,
        headSha: string,
        message: { readonly subject: string; readonly body?: string },
    ) => Promise<boolean>;
};

/** GitHub infrastructure failures defer an issue without handing it off. */
export class GitHubDeliveryError extends RalphieError {}