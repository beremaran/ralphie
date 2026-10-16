import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { RunView } from "../../src/server/ports.ts";
import type { EventSourceLike } from "../src/api/stream.ts";
import { createLiveClient } from "../src/live/client.ts";

class FakeSource implements EventSourceLike {
    readyState = 1;
    closed = false;
    readonly listeners = new Map<
        string,
        Array<(event: MessageEvent) => void>
    >();

    constructor(readonly url: string) {}

    addEventListener(type: string, listener: (event: MessageEvent) => void) {
        this.listeners.set(type, [
            ...(this.listeners.get(type) ?? []),
            listener,
        ]);
    }

    close() {
        this.closed = true;
    }

    emit(type: string, data: unknown, lastEventId = "") {
        const event = {
            data: JSON.stringify(data),
            lastEventId,
        } as MessageEvent;
        for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
}

const setup = () => {
    const sources: FakeSource[] = [];
    const queryClient = new QueryClient();
    const invalidated: unknown[] = [];
    queryClient.invalidateQueries = (async (filters?: {
        queryKey?: unknown;
    }) => {
        invalidated.push(filters?.queryKey);
    }) as QueryClient["invalidateQueries"];
    const client = createLiveClient({
        queryClient,
        connect: (url) => {
            const source = new FakeSource(url);
            sources.push(source);
            return source;
        },
    });
    return { client, sources, invalidated };
};

const view: RunView = {
    runId: "run-1",
    repository: "acme/one",
    status: "active",
    live: true,
    phase: "running",
    stopRequested: false,
    updatedAt: 1,
};

const started = {
    stage: "issue-execution",
    status: "started",
    message: "Executing #7 Fix it...",
    issue: { number: 7, title: "Fix it" },
    runId: "run-1",
    timestamp: "2026-10-14T09:00:00.000Z",
};

test("server changes update the status and invalidate the matching queries", () => {
    const { client, sources, invalidated } = setup();
    expect(sources.map(({ url }) => url)).toEqual(["/api/stream"]);
    sources[0]!.emit("server", { type: "run", run: view });
    sources[0]!.emit("server", { type: "interrupted", runs: [] });
    sources[0]!.emit("server", { type: "repositories" });
    expect(client.store.getState().server.runs["run-1"]).toEqual(view);
    expect(invalidated).toEqual([
        ["runs", "acme/one"],
        ["run", "run-1"],
        ["runs"],
        ["repositories"],
    ]);
    client.close();
    expect(sources[0]!.closed).toBe(true);
});

test("viewing a run reconnects for its records and projects them once", () => {
    const { client, sources } = setup();
    client.view("run-1");
    expect(sources[0]!.closed).toBe(true);
    expect(sources[1]!.url).toBe("/api/stream?run=run-1");
    sources[1]!.emit("record", started, "0");
    sources[1]!.emit("record", started, "0");
    const state = client.store.getState();
    expect(state.runId).toBe("run-1");
    expect(state.run.issues[7]?.state).toBe("running");
    expect(state.run.lastIndex).toBe(0);
    client.view("run-1");
    expect(sources).toHaveLength(2);
});

test("switching runs starts a fresh projection", () => {
    const { client, sources } = setup();
    client.view("run-1");
    sources[1]!.emit("record", started, "0");
    client.view("run-2");
    expect(client.store.getState()).toMatchObject({
        runId: "run-2",
        run: { issueOrder: [], lastIndex: -1 },
    });
    sources[1]!.emit("record", started, "1");
    expect(client.store.getState().run.issueOrder).toEqual([]);
});