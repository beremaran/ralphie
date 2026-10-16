import { expect, test } from "bun:test";
import type { ServerChange } from "../../src/server/ports.ts";
import { readRunEvents } from "../src/api/runs.ts";
import { type EventSourceLike, openLiveStream } from "../src/api/stream.ts";
import { stubApi } from "./support.ts";

class FakeSource implements EventSourceLike {
    static opened: FakeSource[] = [];
    readyState = 0;
    closed = false;
    readonly listeners = new Map<
        string,
        Array<(event: MessageEvent) => void>
    >();

    constructor(readonly url: string) {
        FakeSource.opened.push(this);
    }

    addEventListener(type: string, listener: (event: MessageEvent) => void) {
        this.listeners.set(type, [
            ...(this.listeners.get(type) ?? []),
            listener,
        ]);
    }

    close() {
        this.closed = true;
        this.readyState = 2;
    }

    emit(type: string, data?: unknown, lastEventId = "") {
        const event = {
            data: data === undefined ? "" : JSON.stringify(data),
            lastEventId,
        } as MessageEvent;
        for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
}

const open = (runId?: string) => {
    FakeSource.opened = [];
    const records: Array<{ index: number; record: unknown }> = [];
    const changes: ServerChange[] = [];
    const timers: Array<() => void> = [];
    const stream = openLiveStream({
        ...(runId === undefined ? {} : { runId }),
        onRecord: (record) => records.push(record),
        onServerChange: (change) => changes.push(change),
        connect: (url) => new FakeSource(url),
        schedule: (run) => {
            timers.push(run);
            return () => {};
        },
    });
    return { stream, records, changes, timers };
};

test("streams the viewed run's records by line index and server changes", () => {
    const { records, changes } = open("run-1");
    const source = FakeSource.opened[0]!;
    expect(source.url).toBe("/api/stream?run=run-1");
    source.emit("record", { stage: "run" }, "4");
    source.emit("server", { type: "repositories" });
    expect(records).toEqual([{ index: 4, record: { stage: "run" } }]);
    expect(changes).toEqual([{ type: "repositories" }]);
});

test("opens the server-level stream when no run is viewed", () => {
    open();
    expect(FakeSource.opened[0]!.url).toBe("/api/stream");
});

test("leaves a dropped connection to the browser's reconnect, which sends Last-Event-ID", () => {
    const { timers } = open("run-1");
    const source = FakeSource.opened[0]!;
    source.readyState = 0;
    source.emit("error");
    expect(timers).toEqual([]);
    expect(FakeSource.opened).toHaveLength(1);
});

test("reopens a closed connection after the retry delay", () => {
    const { timers } = open("run-1");
    const source = FakeSource.opened[0]!;
    source.readyState = 2;
    source.emit("error");
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(FakeSource.opened).toHaveLength(2);
    expect(FakeSource.opened[1]!.url).toBe("/api/stream?run=run-1");
});

test("stops after server-stopping and on close", () => {
    const { changes, timers, stream } = open();
    const source = FakeSource.opened[0]!;
    source.emit("server-stopping", { type: "server-stopping" });
    expect(changes).toEqual([{ type: "server-stopping" }]);
    expect(source.closed).toBe(true);
    source.emit("error");
    expect(timers).toEqual([]);
    stream.close();
});

test("reads a run's events page by page until the log ends", async () => {
    const seen: string[] = [];
    stubApi((request) => {
        const url = new URL(request.url);
        seen.push(`${url.pathname}?${url.searchParams}`);
        const from = Number(url.searchParams.get("from"));
        if (from === 0)
            return Response.json({
                from: 0,
                next: 2,
                events: [
                    { index: 0, record: { a: 0 } },
                    { index: 1, record: { a: 1 } },
                ],
            });
        if (from === 2)
            return Response.json({
                from: 2,
                next: 3,
                events: [{ index: 2, record: { a: 2 } }],
            });
        return Response.json({ from, next: from, events: [] });
    });
    expect(await readRunEvents("run 1", 2)).toEqual([
        { index: 0, record: { a: 0 } },
        { index: 1, record: { a: 1 } },
        { index: 2, record: { a: 2 } },
    ]);
    expect(seen).toEqual([
        "/api/runs/run%201/events?from=0&limit=2",
        "/api/runs/run%201/events?from=2&limit=2",
        "/api/runs/run%201/events?from=3&limit=2",
    ]);
});