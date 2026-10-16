import type { RunHistory, SavedRunState } from "../ports.ts";
import type { RunState } from "../state.ts";
import { RunStateStatus } from "../state.ts";

/** What a start finds in a repository's run history. */
export type UnfinishedRun =
    | { readonly kind: "none" }
    | { readonly kind: "found"; readonly state: RunState };

/**
 * Ends one unfinished run for good: `complete` with `ended` and a reason, its
 * issues, worktrees and sessions left as they are. The server's End uses this
 * for an interrupted run too.
 */
export const endUnfinishedRun = (
    history: RunHistory,
    input: {
        readonly repository: string;
        readonly runId: string;
        readonly reason: string;
        readonly at: string;
    },
): Promise<void> => history.end(input);

/**
 * Settles the repository's unfinished runs at startup, while the caller holds
 * the run-history lock. Any run still `active` belongs to a process that died,
 * so it counts as interrupted. A run that cannot resume is ended with a
 * notice: one saved by another state version (never migrated), one that
 * cannot be read, or one whose branch no longer matches. When more than one
 * remains, the newest is kept and the rest are ended as superseded.
 */
export const settleUnfinishedRuns = async (input: {
    readonly history: RunHistory;
    readonly repository: string;
    readonly at: string;
    readonly notify: (message: string) => void;
}): Promise<UnfinishedRun> => {
    const runs = await input.history.list(input.repository);
    const unfinished = runs.filter((run) => run.status !== "complete");
    const candidates: Array<Extract<SavedRunState, { kind: "readable" }>> = [];
    for (const run of unfinished) {
        const saved = await input.history.read(input.repository, run.runId);
        if (saved.kind === "readable") {
            candidates.push(saved);
            continue;
        }
        if (saved.kind === "missing") continue;
        const reason = `Ended at startup: ${saved.message}.`;
        await endUnfinishedRun(input.history, {
            repository: input.repository,
            runId: run.runId,
            reason,
            at: input.at,
        });
        input.notify(`Run ${run.runId} ended: ${saved.message}.`);
    }
    const [newest, ...superseded] = candidates.sort(
        (left, right) =>
            Date.parse(right.state.updatedAt) -
            Date.parse(left.state.updatedAt),
    );
    for (const run of superseded) {
        const reason =
            "Ended at startup: a newer interrupted run for this repository was kept.";
        await endUnfinishedRun(input.history, {
            repository: input.repository,
            runId: run.state.runId,
            reason,
            at: input.at,
        });
        input.notify(`Run ${run.state.runId} ended: superseded.`);
    }
    if (newest === undefined) return { kind: "none" };
    return {
        kind: "found",
        state:
            newest.state.status === RunStateStatus.Active
                ? { ...newest.state, status: RunStateStatus.Interrupted }
                : newest.state,
    };
};