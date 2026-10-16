import { type GitHubIssue } from "../../github/domain.ts";

export type QueuedIssue = {
    readonly issue: GitHubIssue;
    readonly blockedReason?: string;
};

export enum IssueQueueState {
    Ready = "ready",
    DependencyBlocked = "dependency-blocked",
    Exhausted = "exhausted",
}

export type IssueQueue = {
    readonly next: () => GitHubIssue | undefined;
    readonly complete: (issueNumber: number) => void;
    readonly skip: (issueNumber: number) => void;
    readonly refresh: (issues: ReadonlyArray<QueuedIssue>) => number;
    readonly defer: (issue: GitHubIssue, reason: string) => void;
    readonly updateBlock: (
        issueNumber: number,
        reason: string | undefined,
    ) => void;
    readonly pendingCount: () => number;
    readonly processedCount: () => number;
    readonly state: () => IssueQueueState;
    readonly snapshot: () => {
        readonly pending: ReadonlyArray<QueuedIssue>;
        readonly completedIssueNumbers: ReadonlyArray<number>;
        readonly processedCount: number;
    };
};

/** Progress a queue had made before an interruption, restored on resume. */
export type RestoredQueueProgress = {
    readonly processedCount: number;
    readonly completedIssueNumbers: ReadonlyArray<number>;
};

export const createIssueQueue = (
    initialIssues: ReadonlyArray<QueuedIssue>,
    restored?: RestoredQueueProgress,
): IssueQueue => {
    const pending: QueuedIssue[] = [];
    const known = new Set<number>();
    const completed = new Set<number>();
    /** Discovery order: a deferred issue returns to this position. */
    const sequence = new Map<number, number>();
    let processed = restored?.processedCount ?? 0;
    for (const issueNumber of restored?.completedIssueNumbers ?? []) {
        known.add(issueNumber);
        completed.add(issueNumber);
    }

    const refresh = (issues: ReadonlyArray<QueuedIssue>): number => {
        let added = 0;
        for (const issue of issues) {
            const index = pending.findIndex(
                (entry) => entry.issue.number === issue.issue.number,
            );
            if (index !== -1) {
                pending[index] = { ...pending[index], issue: issue.issue };
            }
            if (!known.has(issue.issue.number)) {
                known.add(issue.issue.number);
                sequence.set(issue.issue.number, sequence.size);
                pending.push(issue);
                added += 1;
            }
        }
        return added;
    };

    const insertInDiscoveryOrder = (entry: QueuedIssue): void => {
        const order = sequence.get(entry.issue.number) ?? sequence.size;
        sequence.set(entry.issue.number, order);
        const index = pending.findIndex(
            (candidate) => (sequence.get(candidate.issue.number) ?? 0) > order,
        );
        if (index === -1) pending.push(entry);
        else pending.splice(index, 0, entry);
    };

    refresh(initialIssues);

    return {
        next: () => {
            const readyIndex = pending.findIndex(
                (candidate) => candidate.blockedReason === undefined,
            );
            if (readyIndex === -1) return undefined;

            const [ready] = pending.splice(readyIndex, 1);
            if (!ready) return undefined;
            processed += 1;
            return ready.issue;
        },
        complete: (issueNumber) => {
            known.add(issueNumber);
            completed.add(issueNumber);
        },
        skip: (issueNumber) => {
            processed = Math.max(0, processed - 1);
            known.add(issueNumber);
            completed.add(issueNumber);
        },
        refresh,
        defer: (issue, reason) => {
            processed = Math.max(0, processed - 1);
            insertInDiscoveryOrder({ issue, blockedReason: reason });
        },
        updateBlock: (issueNumber, reason) => {
            const index = pending.findIndex(
                (entry) => entry.issue.number === issueNumber,
            );
            const entry = pending[index];
            if (entry !== undefined) {
                pending[index] = {
                    issue: entry.issue,
                    ...(reason === undefined ? {} : { blockedReason: reason }),
                };
            }
        },
        pendingCount: () => pending.length,
        processedCount: () => processed,
        state: () => {
            if (pending.length === 0) return IssueQueueState.Exhausted;
            return pending.some(
                (candidate) => candidate.blockedReason === undefined,
            )
                ? IssueQueueState.Ready
                : IssueQueueState.DependencyBlocked;
        },
        snapshot: () => ({
            pending: pending.map((entry) => ({
                issue: {
                    ...entry.issue,
                    labels: [...entry.issue.labels],
                    ...(entry.issue.comments === undefined
                        ? {}
                        : {
                              comments: entry.issue.comments.map((comment) => ({
                                  ...comment,
                              })),
                          }),
                },
                ...(entry.blockedReason === undefined
                    ? {}
                    : { blockedReason: entry.blockedReason }),
            })),
            completedIssueNumbers: [...completed],
            processedCount: processed,
        }),
    };
};

/** Preserve discovery ordering and exclude tracking issues from execution. */
export const toQueuedIssues = (
    issues: ReadonlyArray<GitHubIssue>,
): ReadonlyArray<QueuedIssue> => {
    return issues
        .filter((issue) => (issue.subIssueCount ?? 0) === 0)
        .map((issue) => ({ issue }));
};