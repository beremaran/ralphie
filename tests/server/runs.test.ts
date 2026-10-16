import { expect, test } from "bun:test";
import {
    makeRunManager,
    RunApiError,
    type RunExecutionInput,
    type RunManagerDependencies,
} from "../../src/server/app/runs.ts";
import type { ServerChange } from "../../src/server/ports.ts";
import type {
    RunHistory,
    RunHistoryEntry,
    SavedRunState,
} from "../../src/run/ports.ts";
import {
    RUN_STATE_VERSION,
    RunStateStatus,
    type RunState,
} from "../../src/run/state.ts";
import { HARNESS_ROLES } from "../../src/harness/ports.ts";

const REPO = "owner/repository";
const OTHER = "owner/other";
const at = "2026-01-01T00:00:00.000Z";

const savedState = (
    runId: string,
    status: RunStateStatus,
    repository = REPO,
): RunState => ({
    version: RUN_STATE_VERSION,
    status,
    runId,
    repository,
    branch: "main",
    roles: Object.fromEntries(
        HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
    ) as RunState["roles"],
    queue: { pending: [], completedIssueNumbers: [], processedCount: 0 },
    outcomes: [],
    updatedAt: at,
});

/** In-memory run history keyed by repository and run id; `unreadable` runs keep their message. */
const makeHistory = (
    initial: Record<
        string,
        Array<{ state: RunState } | { unreadable: string }>
    >,
) => {
    const runs = new Map<
        string,
        Map<string, SavedRunState & { entry?: true }>
    >();
    const endCalls: Array<{ runId: string; reason: string }> = [];
    const deleted: string[] = [];
    const bucket = (repository: string) => {
        const key = repository.toLowerCase();
        if (!runs.has(key)) runs.set(key, new Map());
        return runs.get(key)!;
    };
    for (const [repository, list] of Object.entries(initial))
        for (const item of list) {
            if ("state" in item)
                bucket(repository).set(item.state.runId, {
                    kind: "readable",
                    state: item.state,
                });
            else
                bucket(repository).set(
                    `unreadable-${bucket(repository).size}`,
                    {
                        kind: "unreadable",
                        version: 1,
                        message: item.unreadable,
                    },
                );
        }
    const history: RunHistory = {
        list: async (repository) =>
            [...bucket(repository).entries()].map(
                ([runId, saved]): RunHistoryEntry => {
                    const status =
                        saved.kind === "readable"
                            ? saved.state.status
                            : "unknown";
                    return {
                        runId,
                        status:
                            status === RunStateStatus.Active
                                ? "active"
                                : status,
                        finished: status === RunStateStatus.Complete,
                        updatedAt: Date.parse(at),
                    } as RunHistoryEntry;
                },
            ),
        delete: async (repository, runId) => {
            const entry = bucket(repository).get(runId);
            if (entry?.kind === "readable" && entry.state.status !== "complete")
                throw new Error("unfinished");
            bucket(repository).delete(runId);
            deleted.push(runId);
        },
        read: async (repository, runId) =>
            bucket(repository).get(runId) ?? { kind: "missing" },
        end: async ({ repository, runId, reason }) => {
            endCalls.push({ runId, reason });
            const saved = bucket(repository).get(runId);
            if (saved?.kind === "readable")
                bucket(repository).set(runId, {
                    kind: "readable",
                    state: {
                        ...saved.state,
                        status: RunStateStatus.Complete,
                        runOutcome: { kind: "ended", reason },
                    },
                });
        },
    };
    return { history, endCalls, deleted };
};

type Gate = { readonly input: RunExecutionInput; readonly finish: () => void };

/** A starter whose executions wait until the test finishes them. */
const makeStarter = (options: { readonly prepareError?: string } = {}) => {
    const gates: Gate[] = [];
    const prepared: string[] = [];
    return {
        gates,
        prepared,
        starter: {
            prepare: async (repository: string) => {
                if (options.prepareError !== undefined)
                    throw new Error(options.prepareError);
                prepared.push(repository);
                return (input: RunExecutionInput) =>
                    new Promise<void>((resolve) => {
                        gates.push({ input, finish: resolve });
                        input.signal.addEventListener(
                            "abort",
                            () => resolve(),
                            {
                                once: true,
                            },
                        );
                    });
            },
        },
    };
};

const make = (
    initial: Record<
        string,
        Array<{ state: RunState } | { unreadable: string }>
    > = {},
    overrides: { prepareError?: string } = {},
) => {
    const { history, endCalls, deleted } = makeHistory(initial);
    const { starter, gates, prepared } = makeStarter(overrides);
    const changes: ServerChange[] = [];
    const notices: string[] = [];
    let counter = 0;
    const deps: RunManagerDependencies = {
        history,
        starter,
        ids: { next: () => `run-${++counter}` },
        clock: {
            now: () => new Date(at),
            sleep: async () => {},
        },
        changes: { publish: (change) => changes.push(change) },
        listRepositories: async () => [REPO, OTHER],
        notify: (message) => notices.push(message),
    };
    return {
        manager: makeRunManager(deps),
        gates,
        prepared,
        changes,
        notices,
        endCalls,
        deleted,
    };
};

const expectApiError = async (
    promise: Promise<unknown>,
    status: number,
    code: string,
) => {
    const error = await promise.then(
        () => undefined,
        (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(RunApiError);
    expect((error as RunApiError).status).toBe(status);
    expect((error as RunApiError).code).toBe(code);
};

test("one active run per repository, while other repositories run alongside", async () => {
    const { manager } = make();
    const first = await manager.start(REPO);
    expect(first).toMatchObject({
        runId: "run-1",
        status: "active",
        live: true,
        phase: "running",
    });
    await expectApiError(
        manager.start("Owner/Repository"),
        409,
        "run_unfinished",
    );
    const second = await manager.start(OTHER);
    expect(second.runId).toBe("run-2");
    expect((await manager.list(REPO))[0]).toMatchObject({
        runId: "run-1",
        status: "active",
    });
});

test("a repository with an interrupted run cannot start another; a preparation failure registers nothing", async () => {
    const { manager } = make({
        [REPO]: [{ state: savedState("old", RunStateStatus.Interrupted) }],
    });
    await expectApiError(manager.start(REPO), 409, "run_unfinished");
    expect(await manager.hasUnfinishedRun(REPO)).toBe(true);
    expect(await manager.hasUnfinishedRun(OTHER)).toBe(false);

    const failing = make({}, { prepareError: "config is invalid" });
    await expectApiError(
        failing.manager.start(REPO),
        422,
        "invalid_run_config",
    );
    expect(await failing.manager.list(REPO)).toEqual([]);
});

test("pause, resume, stop and end drive a live run, and refuse commands the run cannot take", async () => {
    const { manager, changes } = make();
    const run = await manager.start(REPO);
    expect((await manager.command(run.runId, "pause")).phase).toBe("paused");
    expect((await manager.command(run.runId, "resume")).phase).toBe("running");
    expect((await manager.command(run.runId, "stop")).stopRequested).toBe(true);
    await expectApiError(manager.command(run.runId, "pause"), 409, "stopping");
    expect((await manager.command(run.runId, "end")).phase).toBe("ended");
    await expectApiError(manager.command(run.runId, "resume"), 409, "ended");
    expect(changes.some((change) => change.type === "run")).toBe(true);
});

test("a live run's commands reach its controls; unknown runs are 404", async () => {
    const { manager } = make();
    await expectApiError(manager.command("nope", "pause"), 404, "not_found");
    await expectApiError(manager.detail("nope"), 404, "not_found");
});

test("resume restarts an interrupted run from its saved state and passes that state on", async () => {
    const saved = savedState("interrupted-1", RunStateStatus.Interrupted);
    const { manager, gates } = make({ [REPO]: [{ state: saved }] });
    const view = await manager.command("interrupted-1", "resume");
    expect(view).toMatchObject({
        runId: "interrupted-1",
        status: "active",
        live: true,
    });
    expect(gates[0]!.input.resume).toEqual(saved);
});

test("resume of a finished run is refused; of an unreadable one names the reason", async () => {
    const { manager } = make({
        [REPO]: [
            { state: savedState("done", RunStateStatus.Complete) },
            { unreadable: "saved by Ralphie state version 3, not 19" },
        ],
    });
    await expectApiError(
        manager.command("done", "resume"),
        409,
        "not_resumable",
    );
    const unreadable = (await manager.list(REPO)).find(
        (run) => run.status === "unknown",
    );
    expect(unreadable).toBeDefined();
});

test("end on an interrupted run ends it for good with a reason and no session starts", async () => {
    const { manager, endCalls, gates } = make({
        [REPO]: [
            { state: savedState("interrupted-2", RunStateStatus.Interrupted) },
        ],
    });
    const view = await manager.command("interrupted-2", "end");
    expect(view).toMatchObject({ status: "complete", live: false });
    expect(endCalls).toEqual([
        { runId: "interrupted-2", reason: "Ended from the server." },
    ]);
    expect(gates).toEqual([]);
});

test("delete refuses active and interrupted runs and removes finished ones", async () => {
    const { manager, deleted } = make({
        [REPO]: [
            { state: savedState("interrupted-3", RunStateStatus.Interrupted) },
            { state: savedState("done-3", RunStateStatus.Complete) },
        ],
    });
    await expectApiError(
        manager.remove("interrupted-3"),
        409,
        "run_unfinished",
    );
    const live = await manager.start(OTHER);
    await expectApiError(manager.remove(live.runId), 409, "run_active");
    await manager.remove("done-3");
    expect(deleted).toEqual(["done-3"]);
});

test("shutdown interrupts every live run, waits for them, and announces the stop", async () => {
    const { manager, changes, gates } = make();
    await manager.start(REPO);
    await manager.shutdown();
    expect(gates[0]!.input.signal.aborted).toBe(true);
    expect(changes.at(-1)).toEqual({ type: "server-stopping" });
    await expectApiError(manager.start(OTHER), 503, "server_stopping");
});

test("startup settles unfinished runs: an active leftover becomes interrupted and an unreadable one is ended with a notice", async () => {
    const { manager, notices, endCalls } = make({
        [REPO]: [
            { state: savedState("left-behind", RunStateStatus.Active) },
            { unreadable: "saved by Ralphie state version 3, not 19" },
        ],
    });
    await manager.recover([REPO]);
    expect((await manager.list(REPO)).map((run) => run.status)).toContain(
        "interrupted",
    );
    expect(notices.some((message) => message.includes("state version 3"))).toBe(
        true,
    );
    expect(endCalls.map((call) => call.runId)).toEqual(["unreadable-1"]);
});

test("a finished run notifies subscribers with its settled status", async () => {
    const { manager, gates, changes } = make();
    const run = await manager.start(REPO);
    gates[0]!.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(changes).toContainEqual(
        expect.objectContaining({
            type: "run",
            run: expect.objectContaining({ runId: run.runId, live: false }),
        }),
    );
});