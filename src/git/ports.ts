import { RalphieError } from "../shared/error.ts";
import type { CommitMessageDecision } from "../issues/domain/decisions.ts";
import type { DeliveryCommit } from "../issues/domain/delivery-adoption.ts";

/** A clean issue checkout captured before agent work begins. */
export type IssueCheckpoint = {
    readonly branch: string;
    readonly sha: string;
};

export type GitIssueCheckpointService = {
    readonly capture: (
        repositoryPath: string,
        branch: string,
    ) => Promise<IssueCheckpoint>;
    /** Capture tracked and untracked changes without changing the checkout. */
    readonly createPatch: (repositoryPath: string) => Promise<string>;
    readonly restore: (
        repositoryPath: string,
        checkpoint: IssueCheckpoint,
    ) => Promise<void>;
};

export type GitPushFailureKind = "non-fast-forward" | "other";

/** Push failures halt so their created commit can be reconciled on resume. */
export const GitPushFailurePolicy = "halt" as const;
export type GitPushFailurePolicy = typeof GitPushFailurePolicy;

export class GitPushError extends RalphieError {
    readonly kind: GitPushFailureKind;
    readonly policy: GitPushFailurePolicy;
    readonly branch: string;

    constructor(input: {
        readonly kind: GitPushFailureKind;
        readonly policy?: GitPushFailurePolicy;
        readonly branch: string;
        readonly message: string;
        readonly cause?: unknown;
    }) {
        super(input);
        this.name = "GitPushError";
        this.kind = input.kind;
        this.policy = input.policy ?? GitPushFailurePolicy;
        this.branch = input.branch;
    }
}

export type GitIssueOperationError = RalphieError | GitPushError;

export type GitCommitResult = {
    readonly sha: string;
    readonly treeSha: string;
};

export type GitIssueOperationsService = {
    /** Stage tracked, untracked, and deleted files in the issue checkout. */
    readonly stageAll: (repositoryPath: string) => Promise<void>;
    /** Read the complete staged patch, retaining Git's binary patch bytes/text. */
    readonly readStagedBinaryDiff: (repositoryPath: string) => Promise<string>;
    /** Check whether the index contains any staged changes. */
    readonly hasStagedChanges: (repositoryPath: string) => Promise<boolean>;
    /**
     * Commit the validated generated message and verify the staged tree.
     * Repository commit hooks are skipped: verification runs the pre-commit
     * hook beforehand, on the same tree.
     */
    readonly commit: (
        repositoryPath: string,
        message: CommitMessageDecision,
    ) => Promise<GitCommitResult>;
    /**
     * Commit staged changes locally. PR delivery uses `commit` for each
     * verified candidate and publishes it before review.
     */
    readonly commitCandidate: (
        repositoryPath: string,
        message: CommitMessageDecision,
    ) => Promise<GitCommitResult>;
    /** The binary patch from `base` to `head`, for reviewing a commit range. */
    readonly readRangeDiff: (
        repositoryPath: string,
        base: string,
        head: string,
    ) => Promise<string>;
    /**
     * Fold every candidate commit above `baseSha` back into the index (soft
     * reset), keeping the final tree staged and the working tree unchanged.
     */
    readonly squashCandidates: (
        repositoryPath: string,
        baseSha: string,
    ) => Promise<void>;
    /** Push a commit to the explicit delivery branch without force and verify origin. */
    readonly push: (
        repositoryPath: string,
        branch: string,
        expectedCommitSha: string,
    ) => Promise<void>;
};

export type GitRemoteSafetyFailureKind =
    | "origin-mismatch"
    | "diverged-base"
    | "invalid-push-mode";

export type GitDirectPushPolicy =
    | "require-owned-origin"
    | "require-expected-base"
    | "non-force-only";

export type GitPushMode = "non-force" | "force";

export class GitRemoteSafetyError extends RalphieError {
    readonly kind: GitRemoteSafetyFailureKind;
    readonly policy: GitDirectPushPolicy;

    constructor(input: {
        readonly kind: GitRemoteSafetyFailureKind;
        readonly policy: GitDirectPushPolicy;
        readonly message: string;
        readonly cause?: unknown;
    }) {
        super(input);
        this.name = "GitRemoteSafetyError";
        this.kind = input.kind;
        this.policy = input.policy;
    }
}

export type GitRemoteSafetyInput = {
    readonly repository: string;
    readonly repositoryPath: string;
    readonly branch: string;
    /** The exact clean checkout base captured before issue work began. */
    readonly intendedBaseSha: string;
    /** When supplied, HEAD must be this commit and exactly one commit ahead. */
    readonly expectedCommitSha?: string;
    readonly allowMissingBranch?: boolean;
    /** One merge commit may also bring in base branch ancestors. */
    readonly allowBaseMerge?: boolean;
    readonly pushMode?: GitPushMode;
};

export type GitRemoteSafetyReport = {
    readonly repository: string;
    readonly branch: string;
    readonly origin: string;
    readonly commitsBehindBase: number;
    readonly commitsAheadBase: number;
    readonly pushMode: "non-force";
};

export type GitRemoteSafetyService = {
    /** Verify all invariants required immediately before a direct branch push. */
    readonly verifyDirectPush: (
        input: GitRemoteSafetyInput,
    ) => Promise<GitRemoteSafetyReport>;
};

export type GitRepositoryInvariant = {
    readonly branch: string;
    readonly head: string;
};

export type GitRepositoryInvariantService = {
    readonly capture: (
        repositoryPath: string,
        signal?: AbortSignal,
    ) => Promise<GitRepositoryInvariant>;
    readonly verify: (
        repositoryPath: string,
        expected: GitRepositoryInvariant,
        signal?: AbortSignal,
    ) => Promise<void>;
};

export type PreparedRepository = {
    readonly path: string;
    readonly branch: string;
    readonly cloned: boolean;
    readonly branchChanged: boolean;
    readonly cleaned: boolean;
};

export type GitRepositoryService = {
    /**
     * Create a detached issue checkout. `base` is a remote branch name, read
     * from `origin`, or a full commit sha, used as it is.
     */
    readonly createWorktree: (
        clonePath: string,
        path: string,
        base: string,
    ) => Promise<void>;
    /** Remove an issue checkout after its outcome is finalized. */
    readonly removeWorktree: (clonePath: string, path: string) => Promise<void>;
    /** The HEAD of an issue checkout, or undefined when no checkout exists at `path`. */
    readonly worktreeHead: (path: string) => Promise<string | undefined>;
    readonly verifyInstalled: () => Promise<void>;
    readonly prepare: (
        repository: string,
        branch: string | undefined,
        workspace: string,
        destinationPath?: string,
        signal?: AbortSignal,
    ) => Promise<PreparedRepository>;
};
export type GitRepositoryFactsService = {
    /**
     * Plain-text facts (HEAD, branch, status, recent log, tracked files) for
     * read-only sessions, which may not be able to ask Git themselves.
     */
    readonly read: (
        repositoryPath: string,
        signal?: AbortSignal,
    ) => Promise<string>;
};

export type GitWorkingTreeService = {
    /**
     * A digest of HEAD, the index, tracked changes and untracked files. Equal
     * digests mean a session left the checkout as it found it.
     */
    readonly fingerprint: (
        repositoryPath: string,
        signal?: AbortSignal,
    ) => Promise<string>;
};
/** What the remote delivery branch holds, read from origin (ADR-0009). */
export type GitDeliveryHistory = {
    /** The delivery branch head on origin. */
    readonly head: string;
    /** The merge base of the delivery head and the base branch on origin. */
    readonly fixedPoint: string;
    /** Commits from the fixed point to the head, oldest first. */
    readonly commits: ReadonlyArray<DeliveryCommit>;
};

export type GitDeliveryBranchService = {
    /** Create the delivery branch for an issue from `base`, refusing an existing one. */
    readonly prepare: (
        repositoryPath: string,
        base: string,
        issueNumber: number,
    ) => Promise<string>;
    /**
     * Attach an adopted checkout to its delivery branch, creating the local
     * branch at the adopted head. Issue worktrees are created detached, so
     * this is what puts an adopted issue back on `ralphie/issue-<n>`.
     */
    readonly attach: (
        repositoryPath: string,
        branch: string,
        head: string,
    ) => Promise<void>;
    /**
     * Read the issue's delivery branch from origin without changing the
     * checkout. Undefined when origin has no delivery branch for the issue.
     */
    readonly inspect: (
        repositoryPath: string,
        base: string,
        issueNumber: number,
    ) => Promise<GitDeliveryHistory | undefined>;
};
/** Merge a moved remote base into an owned delivery checkout, leaving it staged. */
export type GitBaseMergeService = {
    readonly merge: (input: {
        readonly repository: string;
        readonly repositoryPath: string;
        readonly branch: string;
        readonly base: string;
        readonly expectedHead: string;
    }) => Promise<"current" | "staged" | "conflicted">;
};