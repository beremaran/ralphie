import {
    readdir,
    readFile,
    rename,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import type { RunHistory, RunHistoryEntry, SavedRunState } from "../ports.ts";
import { RUN_STATE_VERSION, runStateSchema } from "../state.ts";
import { RalphieError } from "../../shared/error.ts";
import { repositoryRunsDirectory } from "./layout.ts";

type RawState = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is RawState =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** A state file's contents as an object, or undefined when it is not one. */
const parseState = (text: string): RawState | undefined => {
    try {
        const parsed: unknown = JSON.parse(text);
        return isRecord(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
};

/** The state file as JSON, or undefined when it is missing or not JSON. */
const readRawState = async (runRoot: string): Promise<RawState | undefined> => {
    const text = await readFile(join(runRoot, "state.json"), "utf8").catch(
        () => undefined,
    );
    return text === undefined ? undefined : parseState(text);
};

const statusOf = (raw: RawState | undefined): RunHistoryEntry["status"] => {
    const status = raw?.status;
    return status === "active" ||
        status === "interrupted" ||
        status === "complete"
        ? status
        : "unknown";
};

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
    const raw = await readRawState(runRoot);
    const status = statusOf(raw);
    const updated =
        typeof raw?.updatedAt === "string" ? Date.parse(raw.updatedAt) : NaN;
    const updatedAt = Number.isNaN(updated)
        ? await stat(runRoot).then(
              (info) => info.mtimeMs,
              () => 0,
          )
        : updated;
    return {
        runId,
        status,
        // Lenient on purpose: an unreadable complete state still counts as finished.
        finished: status === "complete",
        updatedAt,
    };
};

const persistAtomically = async (
    path: string,
    value: RawState,
): Promise<void> => {
    const temporaryPath = `${path}.tmp-${crypto.randomUUID()}`;
    try {
        await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
            flag: "wx",
        });
        await rename(temporaryPath, path);
    } catch (cause) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        throw new RalphieError({
            message: `Failed to end run state at ${path}.`,
            cause,
        });
    }
};

/** Run history on disk under `<runsRoot>/<owner>/<repo>/<run-id>/`. */
export const makeFileRunHistory = (runsRoot: string): RunHistory => {
    const runDirectory = (repository: string, runId: string) => {
        const directory = repositoryRunsDirectory(runsRoot, repository);
        const valid = /^[a-zA-Z0-9_-]+$/.test(runId);
        return valid ? join(directory, runId) : undefined;
    };
    return {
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
        read: async (repository, runId): Promise<SavedRunState> => {
            const runRoot = runDirectory(repository, runId);
            if (runRoot === undefined) return { kind: "missing" };
            const text = await readFile(
                join(runRoot, "state.json"),
                "utf8",
            ).catch(() => undefined);
            if (text === undefined) return { kind: "missing" };
            const raw = parseState(text);
            if (raw === undefined) {
                return {
                    kind: "unreadable",
                    version: undefined,
                    message: "its saved state could not be read",
                };
            }
            const parsed = runStateSchema.safeParse(raw);
            if (parsed.success) return { kind: "readable", state: parsed.data };
            const version = raw.version;
            return {
                kind: "unreadable",
                version,
                message:
                    version !== RUN_STATE_VERSION
                        ? `saved by Ralphie state version ${String(version)}, not ${RUN_STATE_VERSION}`
                        : "its saved state could not be read",
            };
        },
        end: async ({ repository, runId, reason, at }) => {
            const runRoot = runDirectory(repository, runId);
            if (runRoot === undefined) {
                throw new RalphieError({
                    message: `Run ${runId} not found for ${repository}.`,
                });
            }
            const raw = (await readRawState(runRoot)) ?? {};
            await persistAtomically(join(runRoot, "state.json"), {
                ...raw,
                status: "complete",
                runOutcome: { kind: "ended", reason },
                updatedAt: at,
            });
        },
    };
};