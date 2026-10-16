import { expect, test } from "bun:test";
import {
    makeRunsApi,
    type RunsApiDependencies,
} from "../../src/server/app/runs-api.ts";
import {
    makeRunManager,
    type RunExecutionInput,
} from "../../src/server/app/runs.ts";
import { makeServerChangeHub } from "../../src/server/app/changes.ts";
import type { RunEventSource } from "../../src/server/ports.ts";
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
import { IssueExecutionOutcomeKind } from "../../src/issues/app/execution-model.ts";
import { HandOffReason } from "../../src/issues/domain/decisions.ts";
import { systemClock } from "../../src/run/adapters/env.ts";

const REPO = "owner/repository";
const BASE = "http://127.0.0.1:4000";

const savedState = (runId: string, status: RunStateStatus): RunState => ({
    version: RUN_STATE_VERSION,
    status,
    runId,
    repository: REPO,
    branch: "main",
    roles: Object.fromEntries(
        HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
    ) as RunState["roles"],
    queue: { pending: [], completedIssueNumbers: [], processedCount: 0 },
    outcomes: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
});

const makeHistory = (states: RunState[]): RunHistory => {
    const saved = new Map<string, SavedRunState>(
        states.map((state) => [state.runId, { kind: "readable", state }]),
    );
    return {
        list: async (): Promise<RunHistoryEntry[]> =>
            [...saved.values()].flatMap((entry) =>
                entry.kind === "readable"
                    ? [
                          {
                              runId: entry.state.runId,
                              status:
                                  entry.state.status === RunStateStatus.Active
                                      ? "active"
                                      : entry.state.status,
                              finished:
                                  entry.state.status ===
                                  RunStateStatus.Complete,
                              updatedAt: Date.parse(entry.state.updatedAt),
                          } as RunHistoryEntry,
                      ]
                    : [],
            ),
        delete: async (_repository, runId) => {
            saved.delete(runId);
        },
        read: async (_repository, runId) =>
            saved.get(runId) ?? { kind: "missing" },
        end: async () => {},
    };
};

const make = (states: RunState[] = [], texts: Record<string, string> = {}) => {
    const hub = makeServerChangeHub();
    const published: string[] = [];
    hub.subscribe((change) => published.push(change.type));
    let counter = 0;
    const runs = makeRunManager({
        history: makeHistory(states),
        starter: {
            prepare: async () => (input: RunExecutionInput) =>
                new Promise<void>((resolve) => {
                    input.signal.addEventListener("abort", () => resolve(), {
                        once: true,
                    });
                }),
        },
        ids: { next: () => `run-${++counter}` },
        clock: systemClock,
        changes: hub,
        listRepositories: async () => [REPO],
        notify: () => {},
    });
    const eventTexts = new Map(Object.entries(texts));
    const events: RunEventSource = {
        read: async (_repository, runId) => eventTexts.get(runId),
    };
    const dependencies: RunsApiDependencies = {
        runs,
        events,
        changes: hub,
        clock: systemClock,
    };
    return { api: makeRunsApi(dependencies), runs, hub, eventTexts, published };
};

const request = (path: string, init: RequestInit = {}): Request =>
    new Request(`${BASE}${path}`, {
        ...init,
        headers: { Host: "127.0.0.1:4000", ...(init.headers ?? {}) },
    });

const post = (path: string) =>
    request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
    });

const errorCode = async (
    response: Response | undefined,
): Promise<string | undefined> =>
    ((await response?.json()) as { error?: { code: string } }).error?.code;

test("the run list needs a repository and reports its runs", async () => {
    const { api } = make();
    const missing = await api(request("/api/runs"));
    expect(missing?.status).toBe(400);
    const list = await api(request(`/api/runs?repository=${REPO}`));
    expect(await list?.json()).toEqual({ runs: [] });
});

const eventLines = (records: ReadonlyArray<unknown>): string =>
    records.map((record) => `${JSON.stringify(record)}\n`).join("");

const usageRecord = (usage: Record<string, number>) => ({
    type: "session_event",
    sessionID: "s-1",
    directory: "/work",
    harness: "claude",
    role: "implementer",
    issue: 10,
    event: { type: "usage", ...usage },
});

const finishedState = (): RunState => ({
    ...savedState("done-1", RunStateStatus.Complete),
    runOutcome: { kind: "stopped" },
    updatedAt: "2026-10-14T10:00:00.000Z",
    outcomes: [
        {
            issueNumber: 10,
            outcome: {
                kind: IssueExecutionOutcomeKind.Completed,
                completion: "pushed-commit",
                commitSha: "abc",
            },
        },
        {
            issueNumber: 11,
            outcome: {
                kind: IssueExecutionOutcomeKind.AwaitingMerge,
                pullRequestUrl: "https://github.com/owner/repository/pull/5",
                pullRequestNumber: 5,
                commitSha: "def",
                reviewCount: 1,
            },
        },
        {
            issueNumber: 12,
            outcome: {
                kind: IssueExecutionOutcomeKind.HandOff,
                reason: HandOffReason.MissingInformation,
                summary: "Unclear.",
                evidence: ["e"],
                questions: ["q?"],
                route: "hand-off",
            },
        },
        {
            issueNumber: 13,
            outcome: {
                kind: IssueExecutionOutcomeKind.Skipped,
                reason: "Not eligible.",
            },
        },
    ],
});

test("the run list summarizes each finished run from its state and events", async () => {
    const { api } = make(
        [finishedState(), savedState("open-1", RunStateStatus.Interrupted)],
        {
            "done-1": `${eventLines([
                {
                    stage: "run",
                    status: "info",
                    message: "Ralphie started.",
                    runId: "done-1",
                    timestamp: "2026-10-14T09:00:00.000Z",
                },
                usageRecord({ inputTokens: 100, outputTokens: 20 }),
                usageRecord({
                    inputTokens: 5,
                    outputTokens: 1,
                    cacheReadTokens: 7,
                    costUsd: 0.25,
                }),
            ])}not json\n`,
        },
    );
    const list = await api(request(`/api/runs?repository=${REPO}`));
    const { runs } = (await list?.json()) as {
        runs: Array<{ runId: string; summary?: unknown }>;
    };
    expect(runs.find((run) => run.runId === "done-1")?.summary).toEqual({
        outcome: { kind: "stopped" },
        startedAt: "2026-10-14T09:00:00.000Z",
        endedAt: "2026-10-14T10:00:00.000Z",
        delivered: 1,
        awaitingMerge: 1,
        handOffs: 1,
        usage: {
            inputTokens: 105,
            outputTokens: 21,
            cacheReadTokens: 7,
            cacheWriteTokens: 0,
            costUsd: 0.25,
        },
    });
    expect(runs.find((run) => run.runId === "open-1")?.summary).toBeUndefined();
});

test("a finished run without events or readable state still lists with what is known", async () => {
    const { api } = make([finishedState()]);
    const list = await api(request(`/api/runs?repository=${REPO}`));
    const { runs } = (await list?.json()) as {
        runs: Array<{ summary?: Record<string, unknown> }>;
    };
    expect(runs[0]?.summary).toEqual({
        outcome: { kind: "stopped" },
        endedAt: "2026-10-14T10:00:00.000Z",
        delivered: 1,
        awaitingMerge: 1,
        handOffs: 1,
        usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
        },
    });
});

test("starting a run returns 201 and a second start for the repository is refused with 409", async () => {
    const { api } = make();
    const created = await api(post(`/api/repositories/owner/repository/runs`));
    expect(created?.status).toBe(201);
    expect(await created?.json()).toMatchObject({
        run: { runId: "run-1", status: "active", phase: "running" },
    });
    const refused = await api(post(`/api/repositories/owner/repository/runs`));
    expect(refused?.status).toBe(409);
    expect(await errorCode(refused)).toBe("run_unfinished");
});

test("a run's state is readable and unknown runs are 404", async () => {
    const { api } = make([savedState("saved-1", RunStateStatus.Interrupted)]);
    const detail = await api(request("/api/runs/saved-1"));
    expect(detail?.status).toBe(200);
    expect(await detail?.json()).toMatchObject({
        run: {
            runId: "saved-1",
            status: "interrupted",
            live: false,
            progress: { pendingIssues: 0 },
        },
    });
    const missing = await api(request("/api/runs/unknown"));
    expect(missing?.status).toBe(404);
});

test("events are paged by line index, with the next index to request", async () => {
    const lines =
        Array.from({ length: 5 }, (_, n) => JSON.stringify({ n })).join("\n") +
        "\n";
    const { api } = make([savedState("saved-2", RunStateStatus.Interrupted)], {
        "saved-2": lines,
    });
    const page = await api(request("/api/runs/saved-2/events?from=1&limit=2"));
    expect(await page?.json()).toEqual({
        from: 1,
        next: 3,
        events: [
            { index: 1, record: { n: 1 } },
            { index: 2, record: { n: 2 } },
        ],
    });
    const all = await api(request("/api/runs/saved-2/events"));
    expect(((await all?.json()) as { events: unknown[] }).events).toHaveLength(
        5,
    );
    const bad = await api(request("/api/runs/saved-2/events?from=-1"));
    expect(bad?.status).toBe(400);
});

test("pause and resume answer with the run; commands use POST only", async () => {
    const { api } = make();
    const started = await api(post(`/api/repositories/owner/repository/runs`));
    const runId = ((await started?.json()) as { run: { runId: string } }).run
        .runId;
    const paused = await api(post(`/api/runs/${runId}/pause`));
    expect(await paused?.json()).toMatchObject({ run: { phase: "paused" } });
    const resumed = await api(post(`/api/runs/${runId}/resume`));
    expect(await resumed?.json()).toMatchObject({ run: { phase: "running" } });
    const wrongMethod = await api(request(`/api/runs/${runId}/pause`));
    expect(wrongMethod?.status).toBe(405);
});

test("delete removes finished history and refuses interrupted runs with 409", async () => {
    const { api } = make([
        savedState("interrupted-1", RunStateStatus.Interrupted),
        savedState("done-1", RunStateStatus.Complete),
    ]);
    const refused = await api(
        request("/api/runs/interrupted-1", { method: "DELETE" }),
    );
    expect(refused?.status).toBe(409);
    const removed = await api(
        request("/api/runs/done-1", { method: "DELETE" }),
    );
    expect(removed?.status).toBe(204);
});

const TIMED_OUT = Symbol("timed out");

/** Reads chunks until `done` holds; `ended` says whether the stream then closes promptly. */
const readUntil = async (
    body: ReadableStream<Uint8Array>,
    done: (text: string) => boolean,
): Promise<{ text: string; ended: boolean }> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const next = (milliseconds: number) =>
        Promise.race([
            reader.read(),
            new Promise<typeof TIMED_OUT>((resolve) =>
                setTimeout(() => resolve(TIMED_OUT), milliseconds),
            ),
        ]);
    let text = "";
    const deadline = Date.now() + 4000;
    try {
        while (!done(text)) {
            const chunk = await next(Math.max(0, deadline - Date.now()));
            if (chunk === TIMED_OUT) return { text, ended: false };
            if (chunk.done) return { text, ended: true };
            text += decoder.decode(chunk.value, { stream: true });
        }
        const after = await next(300);
        if (after === TIMED_OUT) return { text, ended: false };
        if (after.done) return { text, ended: true };
        return {
            text: text + decoder.decode(after.value, { stream: true }),
            ended: false,
        };
    } finally {
        await reader.cancel().catch(() => undefined);
    }
};

test("the stream replays records after Last-Event-ID and then tails new ones", async () => {
    const lines = ['{"n":0}', '{"n":1}', '{"n":2}'].join("\n") + "\n";
    const { api, eventTexts } = make(
        [savedState("live-1", RunStateStatus.Interrupted)],
        { "live-1": lines },
    );
    const response = await api(
        request("/api/stream?run=live-1", {
            headers: { "Last-Event-ID": "0" },
        }),
    );
    expect(response?.headers.get("Content-Type")).toContain(
        "text/event-stream",
    );
    const body = response!.body!;
    const first = await readUntil(body, (text) => text.includes("id: 2"));
    expect(first.text.startsWith("retry: 2000\n\n")).toBe(true);
    expect(first.text).toContain('id: 1\nevent: record\ndata: {"n":1}');
    expect(first.text).not.toContain("id: 0\n");
    eventTexts.set("live-1", `${lines}{"n":3}\n`);
    const tailing = await api(
        request("/api/stream?run=live-1", {
            headers: { "Last-Event-ID": "2" },
        }),
    );
    const more = await readUntil(tailing!.body!, (text) =>
        text.includes("id: 3"),
    );
    expect(more.text).toContain('id: 3\nevent: record\ndata: {"n":3}');
});

test("the server-level stream carries changes and ends with server-stopping", async () => {
    const { api, hub, runs } = make();
    const response = await api(request("/api/stream"));
    const pending = readUntil(response!.body!, (text) =>
        text.includes("server-stopping"),
    );
    hub.publish({ type: "repositories" });
    await runs.shutdown();
    const { text, ended } = await pending;
    expect(text).toContain('event: server\ndata: {"type":"repositories"}');
    expect(text).toContain("event: server-stopping");
    expect(ended).toBe(true);
});

test("a stream for an unknown run is 404", async () => {
    const { api } = make();
    const response = await api(request("/api/stream?run=missing"));
    expect(response?.status).toBe(404);
});