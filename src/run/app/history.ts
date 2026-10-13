import type { RunHistory } from "../ports.ts";

/**
 * Delete the repository's oldest finished runs beyond `keep`. Active and
 * interrupted runs are not counted; other repositories are untouched. Best
 * effort: history that cannot be read or removed never fails a run.
 */
export const pruneFinishedRuns = async (input: {
    readonly history: RunHistory;
    readonly repository: string;
    readonly keep: number;
}): Promise<void> => {
    try {
        const runs = await input.history.list(input.repository);
        const finished = runs.filter((run) => run.finished);
        await Promise.all(
            finished
                .slice(input.keep)
                .map((run) =>
                    input.history
                        .delete(input.repository, run.runId)
                        .catch(() => undefined),
                ),
        );
    } catch {
        return;
    }
};