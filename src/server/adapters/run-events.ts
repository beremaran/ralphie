import { readFile } from "node:fs/promises";

import type { RunEventSource } from "../ports.ts";

/**
 * Reads a run's `events.jsonl`. The composition root supplies where that file
 * lives, so this adapter depends on no other context.
 */
export const makeRunEventSource = (
    eventLogPath: (repository: string, runId: string) => string,
): RunEventSource => ({
    read: async (repository, runId) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(runId)) return undefined;
        return readFile(eventLogPath(repository, runId), "utf8").catch(
            () => undefined,
        );
    },
});