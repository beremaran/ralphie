import type { RunView, ServerChange } from "../../../src/server/ports.ts";
import { classifyRun } from "./phase.ts";

/**
 * Server-level state from `/api/stream`: every run that is live or
 * interrupted, and the stalls in progress per run. Pure, like the run
 * projection.
 */
export type ServerStatus = {
    readonly runs: Readonly<Record<string, RunView>>;
    /** Stall keys in progress per run id: an issue number or `config`. */
    readonly stalls: Readonly<Record<string, ReadonlyArray<string>>>;
    /** True once the server announced it is stopping. */
    readonly stopping: boolean;
};

/** What the rail shows for a repository with a live or interrupted run. */
export type RepositoryStatus = {
    readonly runId: string;
    readonly dot: "running" | "paused" | "stopping" | "interrupted";
    readonly stalled: boolean;
};

export const emptyServerStatus = (): ServerStatus => ({
    runs: {},
    stalls: {},
    stopping: false,
});

const without = <T>(
    record: Readonly<Record<string, T>>,
    key: string,
): Record<string, T> => {
    const { [key]: _removed, ...rest } = record;
    return rest;
};

const isOpen = (run: RunView): boolean => {
    switch (classifyRun(run)) {
        case "ended":
        case "inactive":
            return false;
        default:
            return true;
    }
};

const applyRun = (status: ServerStatus, run: RunView): ServerStatus =>
    isOpen(run)
        ? { ...status, runs: { ...status.runs, [run.runId]: run } }
        : {
              ...status,
              runs: without(status.runs, run.runId),
              stalls: without(status.stalls, run.runId),
          };

const applyInterrupted = (
    status: ServerStatus,
    runs: ReadonlyArray<RunView>,
): ServerStatus => {
    const kept = Object.values(status.runs).filter(
        (run) => run.status !== "interrupted",
    );
    return {
        ...status,
        runs: Object.fromEntries(
            [...kept, ...runs].map((run) => [run.runId, run]),
        ),
    };
};

const STALL = /^stall (started|cleared|ended)(?: for #(\d+))?/;

const applyStall = (
    status: ServerStatus,
    runId: string,
    message: string,
): ServerStatus => {
    const match = STALL.exec(message);
    if (match === null) return status;
    const key = match[2] ?? "config";
    const current = (status.stalls[runId] ?? []).filter((k) => k !== key);
    const next = match[1] === "started" ? [...current, key] : current;
    return {
        ...status,
        stalls:
            next.length === 0
                ? without(status.stalls, runId)
                : { ...status.stalls, [runId]: next },
    };
};

export const applyServerChange = (
    status: ServerStatus,
    change: ServerChange,
): ServerStatus => {
    switch (change.type) {
        case "run":
            return applyRun(status, change.run);
        case "interrupted":
            return applyInterrupted(status, change.runs);
        case "stall":
            return applyStall(status, change.runId, change.message);
        case "server-stopping":
            return { ...status, stopping: true };
        default:
            return status;
    }
};

const dotOf = (run: RunView): RepositoryStatus["dot"] => {
    switch (classifyRun(run)) {
        case "interrupted":
            return "interrupted";
        case "paused":
            return "paused";
        case "stopping":
            return "stopping";
        default:
            return "running";
    }
};

/** The repository's open run, live before interrupted; a repository has at most one. */
export const openRunFor = (
    status: ServerStatus,
    repository: string,
): RunView | undefined => {
    const runs = Object.values(status.runs).filter(
        (run) => run.repository.toLowerCase() === repository.toLowerCase(),
    );
    return runs.find((run) => run.live) ?? runs[0];
};

export const repositoryStatus = (
    status: ServerStatus,
    repository: string,
): RepositoryStatus | undefined => {
    const run = openRunFor(status, repository);
    if (run === undefined) return undefined;
    return {
        runId: run.runId,
        dot: dotOf(run),
        stalled: (status.stalls[run.runId]?.length ?? 0) > 0,
    };
};