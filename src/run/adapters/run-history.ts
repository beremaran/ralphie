import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/** How many runs, the current one included, run history keeps. */
export const RUN_HISTORY_LIMIT = 20;

const modifiedAt = async (path: string): Promise<number | undefined> => {
    try {
        return (await stat(path)).mtimeMs;
    } catch {
        return undefined;
    }
};

/**
 * Delete the oldest runs so that, with the starting run, at most
 * {@link RUN_HISTORY_LIMIT} remain. Best effort: history that cannot be read
 * or removed never stops a run.
 */
export const pruneRunHistory = async (input: {
    readonly directory: string;
    readonly currentRunId: string;
    readonly limit?: number;
}): Promise<void> => {
    const keep = (input.limit ?? RUN_HISTORY_LIMIT) - 1;
    let names: string[];
    try {
        names = await readdir(input.directory);
    } catch {
        return;
    }
    const runs = await Promise.all(
        names
            .filter((name) => name !== input.currentRunId)
            .map(async (name) => {
                const path = join(input.directory, name);
                return { path, modified: await modifiedAt(path) };
            }),
    );
    const oldestLast = runs
        .filter((run) => run.modified !== undefined)
        .sort((left, right) => (right.modified ?? 0) - (left.modified ?? 0));
    await Promise.all(
        oldestLast
            .slice(Math.max(keep, 0))
            .map((run) =>
                rm(run.path, { recursive: true, force: true }).catch(
                    () => undefined,
                ),
            ),
    );
};