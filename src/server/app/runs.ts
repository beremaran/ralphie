import { makeRunControl } from "../../run/app/run-control.ts";
import {
    endUnfinishedRun,
    settleUnfinishedRuns,
} from "../../run/app/startup.ts";
import type {
    Clock,
    IdGenerator,
    RunControlCommand,
    RunControlService,
    RunHistory,
    RunHistoryEntry,
    SavedRunState,
} from "../../run/ports.ts";
import type { RunState } from "../../run/state.ts";
import { errorMessage } from "../../shared/error.ts";
import type {
    RunDetailView,
    RunStatus,
    RunView,
    ServerChange,
} from "../ports.ts";

/** A refusal or lookup failure the HTTP layer maps to a JSON error response. */
export class RunApiError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.name = "RunApiError";
        this.status = status;
        this.code = code;
    }
}

export type RunExecutionInput = {
    readonly runId: string;
    /** The saved state of an interrupted run being resumed; absent for a new run. */
    readonly resume: RunState | undefined;
    readonly control: RunControlService;
    /** Aborts when the server stops: the run is interrupted, not ended. */
    readonly signal: AbortSignal;
    /** Reports a stall as it starts or clears. */
    readonly onStall: (message: string) => void;
};

/** Runs one workflow pass to completion; resolves when the run has finished or was interrupted. */
export type RunExecution = (input: RunExecutionInput) => Promise<void>;

/**
 * Checks a repository's configuration before a run is registered, then
 * returns how to execute it. A rejected `prepare` refuses the start.
 */
export type RunStarter = {
    readonly prepare: (repository: string) => Promise<RunExecution>;
};

export type RunManagerDependencies = {
    readonly history: RunHistory;
    readonly starter: RunStarter;
    readonly ids: IdGenerator;
    readonly clock: Clock;
    readonly changes: { readonly publish: (change: ServerChange) => void };
    /** Tracked repositories; runs are found and recovered only within them. */
    readonly listRepositories: () => Promise<ReadonlyArray<string>>;
    readonly notify: (message: string) => void;
};

type LiveRun = {
    readonly runId: string;
    readonly repository: string;
    readonly control: RunControlService;
    readonly abort: AbortController;
    readonly done: Promise<void>;
};

const conflict = (code: string, message: string): RunApiError =>
    new RunApiError(409, code, message);

const notFound = (runId: string): RunApiError =>
    new RunApiError(404, "not_found", `Run ${runId} not found.`);

const statusOf = (entry: RunHistoryEntry): RunStatus => {
    if (entry.status === "complete") return "complete";
    if (entry.status === "unknown") return "unknown";
    // A saved `active` run with no live owner was left by a process that died.
    return "interrupted";
};

/** The progress and outcome summary of a saved run, or why it cannot be read. */
const summaryOf = (
    saved: SavedRunState,
): Pick<RunDetailView, "progress" | "runOutcome" | "unreadable"> => {
    if (saved.kind === "unreadable") return { unreadable: saved.message };
    if (saved.kind === "missing") return {};
    const { state } = saved;
    return {
        ...(state.runOutcome === undefined
            ? {}
            : { runOutcome: state.runOutcome }),
        progress: {
            pendingIssues: state.queue.pending.length,
            completedIssues: state.queue.completedIssueNumbers.length,
            inFlight: (state.inFlight ?? []).map((issue) => ({
                issueNumber: issue.issueNumber,
                stage: issue.stage,
            })),
            outcomes: state.outcomes.map(({ issueNumber, outcome }) => ({
                issueNumber,
                kind: outcome.kind,
            })),
        },
    };
};

const keyOf = (repository: string): string => repository.toLowerCase();

/**
 * The server's runs: the live ones it executes, and the saved ones it can
 * resume, end or delete. At most one run per repository is active or
 * interrupted; runs of different repositories share the slot pool.
 */
export const makeRunManager = (deps: RunManagerDependencies) => {
    const live = new Map<string, LiveRun>();
    const reserved = new Set<string>();
    let stopping = false;

    const now = (): number => deps.clock.now().getTime();
    const publish = (change: ServerChange): void =>
        deps.changes.publish(change);

    const liveView = (run: LiveRun): RunView => {
        const snapshot = run.control.snapshot();
        return {
            runId: run.runId,
            repository: run.repository,
            status: "active",
            live: true,
            phase: snapshot.phase,
            stopRequested: snapshot.stopRequested,
            updatedAt: now(),
        };
    };

    const savedView = (
        repository: string,
        entry: RunHistoryEntry,
    ): RunView => ({
        runId: entry.runId,
        repository,
        status: statusOf(entry),
        live: false,
        stopRequested: false,
        updatedAt: entry.updatedAt,
    });

    const liveIn = (repository: string): LiveRun[] =>
        [...live.values()].filter(
            (run) => keyOf(run.repository) === keyOf(repository),
        );

    const list = async (repository: string): Promise<RunView[]> => {
        const entries = await deps.history.list(repository);
        const saved = entries.map((entry) => {
            const run = live.get(entry.runId);
            return run === undefined
                ? savedView(repository, entry)
                : liveView(run);
        });
        const unsaved = liveIn(repository)
            .filter(
                (run) => !entries.some((entry) => entry.runId === run.runId),
            )
            .map(liveView);
        return [...unsaved, ...saved];
    };

    const blockingRun = async (
        repository: string,
    ): Promise<RunView | undefined> =>
        (await list(repository)).find(
            (run) => run.status === "active" || run.status === "interrupted",
        );

    const locate = async (
        runId: string,
    ): Promise<
        { readonly repository: string; readonly view: RunView } | undefined
    > => {
        const run = live.get(runId);
        if (run !== undefined)
            return { repository: run.repository, view: liveView(run) };
        for (const repository of await deps.listRepositories()) {
            const entry = (await deps.history.list(repository)).find(
                (candidate) => candidate.runId === runId,
            );
            if (entry !== undefined)
                return { repository, view: savedView(repository, entry) };
        }
        return undefined;
    };

    const requireLocated = async (runId: string) => {
        const found = await locate(runId);
        if (found === undefined) throw notFound(runId);
        return found;
    };

    const interruptedRuns = async (): Promise<RunView[]> => {
        const runs: RunView[] = [];
        for (const repository of await deps.listRepositories())
            runs.push(
                ...(await list(repository)).filter(
                    (run) => !run.live && run.status === "interrupted",
                ),
            );
        return runs;
    };

    const withRepository = async <T>(
        repository: string,
        work: () => Promise<T>,
    ): Promise<T> => {
        if (stopping)
            throw new RunApiError(
                503,
                "server_stopping",
                "The server is stopping.",
            );
        const key = keyOf(repository);
        if (reserved.has(key))
            throw conflict(
                "run_unfinished",
                `${repository} is starting or stopping a run; try again.`,
            );
        reserved.add(key);
        try {
            return await work();
        } finally {
            reserved.delete(key);
        }
    };

    const prepareFor = async (repository: string): Promise<RunExecution> => {
        try {
            return await deps.starter.prepare(repository);
        } catch (error) {
            throw new RunApiError(
                422,
                "invalid_run_config",
                errorMessage(error),
            );
        }
    };

    const publishSettled = async (repository: string, runId: string) => {
        const runs = await list(repository);
        const view = runs.find((run) => run.runId === runId) ?? {
            runId,
            repository,
            status: "unknown" as const,
            live: false,
            stopRequested: false,
            updatedAt: now(),
        };
        publish({ type: "run", run: view });
        publish({ type: "interrupted", runs: await interruptedRuns() });
    };

    const launch = (
        repository: string,
        runId: string,
        execution: RunExecution,
        resume: RunState | undefined,
    ): RunView => {
        const control = makeRunControl(
            resume?.stopRequested === true
                ? { phase: "stopping", stopRequested: true }
                : undefined,
        );
        const abort = new AbortController();
        const onStall = (message: string) =>
            publish({ type: "stall", runId, repository, message });
        const done = Promise.resolve()
            .then(() =>
                execution({
                    runId,
                    resume,
                    control,
                    signal: abort.signal,
                    onStall,
                }),
            )
            .catch((error: unknown) =>
                deps.notify(`Run ${runId} failed: ${errorMessage(error)}`),
            )
            .finally(() => {
                unsubscribe();
                live.delete(runId);
            })
            .then(() => publishSettled(repository, runId))
            .catch(() => undefined);
        const run: LiveRun = { runId, repository, control, abort, done };
        live.set(runId, run);
        const unsubscribe = control.subscribe(() =>
            publish({ type: "run", run: liveView(run) }),
        );
        publish({ type: "run", run: liveView(run) });
        return liveView(run);
    };

    const start = (repository: string): Promise<RunView> =>
        withRepository(repository, async () => {
            if ((await blockingRun(repository)) !== undefined)
                throw conflict(
                    "run_unfinished",
                    `${repository} has an unfinished run. Resume or end it first.`,
                );
            const execution = await prepareFor(repository);
            return launch(repository, deps.ids.next(), execution, undefined);
        });

    const resumeInterrupted = (repository: string, runId: string) =>
        withRepository(repository, async () => {
            if (liveIn(repository).length > 0)
                throw conflict(
                    "run_unfinished",
                    `${repository} has an active run.`,
                );
            const saved = await deps.history.read(repository, runId);
            if (saved.kind !== "readable")
                throw conflict(
                    "not_resumable",
                    saved.kind === "unreadable"
                        ? saved.message
                        : "its saved state is missing",
                );
            const execution = await prepareFor(repository);
            return launch(repository, runId, execution, saved.state);
        });

    const endInterrupted = async (
        repository: string,
        view: RunView,
    ): Promise<RunView> => {
        if (view.status !== "interrupted")
            throw conflict(
                "run_finished",
                `Run ${view.runId} has already finished.`,
            );
        await endUnfinishedRun(deps.history, {
            repository,
            runId: view.runId,
            reason: "Ended from the server.",
            at: deps.clock.now().toISOString(),
        });
        const ended: RunView = { ...view, status: "complete" };
        publish({ type: "run", run: ended });
        publish({ type: "interrupted", runs: await interruptedRuns() });
        return ended;
    };

    const liveCommand = (run: LiveRun, name: RunControlCommand): RunView => {
        const result = run.control[name]();
        if (!result.ok)
            throw conflict(
                result.reason,
                `Run ${run.runId} is ${result.reason}.`,
            );
        return liveView(run);
    };

    const command = async (
        runId: string,
        name: RunControlCommand,
    ): Promise<RunView> => {
        const run = live.get(runId);
        if (run !== undefined) return liveCommand(run, name);
        const found = await requireLocated(runId);
        if (name === "end") return endInterrupted(found.repository, found.view);
        if (name === "resume" && found.view.status === "interrupted")
            return resumeInterrupted(found.repository, runId);
        if (name === "resume")
            throw conflict("not_resumable", `Run ${runId} cannot be resumed.`);
        throw conflict("not_active", `Run ${runId} is not active.`);
    };

    const detail = async (runId: string): Promise<RunDetailView> => {
        const found = await requireLocated(runId);
        const saved = await deps.history.read(found.repository, runId);
        return { ...found.view, ...summaryOf(saved) };
    };

    const remove = async (runId: string): Promise<void> => {
        if (live.has(runId))
            throw conflict("run_active", `Run ${runId} is active.`);
        const found = await requireLocated(runId);
        if (found.view.status !== "complete")
            throw conflict(
                "run_unfinished",
                `Run ${runId} is interrupted; resume or end it before deleting it.`,
            );
        await deps.history
            .delete(found.repository, runId)
            .catch((error: unknown) => {
                throw conflict("run_unfinished", errorMessage(error));
            });
    };

    const hasUnfinishedRun = async (repository: string): Promise<boolean> =>
        (await blockingRun(repository)) !== undefined;

    /** Settles each tracked repository's leftover runs at startup, with a notice for each. */
    const recover = async (
        repositories: ReadonlyArray<string>,
    ): Promise<void> => {
        for (const repository of repositories)
            await settleUnfinishedRuns({
                history: deps.history,
                repository,
                at: deps.clock.now().toISOString(),
                notify: deps.notify,
            });
    };

    /** Interrupts every live run, waits for each to settle, then announces the stop last. */
    const shutdown = async (): Promise<void> => {
        stopping = true;
        const runs = [...live.values()];
        for (const run of runs) run.abort.abort();
        await Promise.all(runs.map((run) => run.done));
        publish({ type: "server-stopping" });
    };

    /** The state a new stream client starts from: live runs, then interrupted ones. */
    const initialChanges = async (): Promise<ServerChange[]> => [
        ...[...live.values()].map(
            (run): ServerChange => ({ type: "run", run: liveView(run) }),
        ),
        { type: "interrupted", runs: await interruptedRuns() },
    ];

    const listAll = async (): Promise<RunView[]> => {
        const views: RunView[] = [];
        for (const repository of await deps.listRepositories())
            views.push(...(await list(repository)));
        return views;
    };

    /** One run's saved state, read without migrating it. */
    const saved = (repository: string, runId: string): Promise<SavedRunState> =>
        deps.history.read(repository, runId);

    return {
        list,
        listAll,
        saved,
        locate,
        detail,
        start,
        command,
        remove,
        hasUnfinishedRun,
        recover,
        shutdown,
        initialChanges,
    };
};

export type RunManager = ReturnType<typeof makeRunManager>;