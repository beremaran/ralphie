import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import type { RunHistory, RunHistoryEntry } from "../ports.ts";
import { runStateSchema, RunStateStatus } from "../state.ts";
import { RalphieError } from "../../shared/error.ts";
import { repositoryRunsDirectory } from "./layout.ts";

const readEntry = async (
    directory: string,
    runId: string,
): Promise<RunHistoryEntry | undefined> => {
    const runRoot = join(directory, runId);
    try {
        if (!(await stat(runRoot)).isDirectory()) return undefined;
    } catch {
        return undefined;
    }
    try {
        const state = runStateSchema.parse(
            JSON.parse(await readFile(join(runRoot, "state.json"), "utf8")),
        );
        return {
            runId,
            finished: state.status === RunStateStatus.Complete,
            updatedAt: Date.parse(state.updatedAt),
        };
    } catch {
        // Missing or unreadable state: never finished, so never pruned.
        const modified = await stat(runRoot).then(
            (info) => info.mtimeMs,
            () => 0,
        );
        return { runId, finished: false, updatedAt: modified };
    }
};

/** Run history on disk under `<runsRoot>/<owner>/<repo>/<run-id>/`. */
export const makeFileRunHistory = (runsRoot: string): RunHistory => ({
    list: async (repository) => {
        const directory = repositoryRunsDirectory(runsRoot, repository);
        let names: string[];
        try {
            names = await readdir(directory);
        } catch {
            return [];
        }
        const entries = await Promise.all(
            names.map((name) => readEntry(directory, name)),
        );
        return entries
            .filter((entry) => entry !== undefined)
            .sort((left, right) => right.updatedAt - left.updatedAt);
    },
    delete: async (repository, runId) => {
        const directory = repositoryRunsDirectory(runsRoot, repository);
        const entry = /^[a-zA-Z0-9_-]+$/.test(runId)
            ? await readEntry(directory, runId)
            : undefined;
        if (entry === undefined) {
            throw new RalphieError({
                message: `Run ${runId} not found for ${repository}.`,
            });
        }
        if (!entry.finished) {
            throw new RalphieError({
                message: `Run ${runId} is active or interrupted and cannot be deleted.`,
            });
        }
        await rm(join(directory, runId), { recursive: true, force: true });
    },
});