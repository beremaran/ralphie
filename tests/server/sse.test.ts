import { expect, test } from "bun:test";
import {
    readEventLines,
    replayStartFor,
    sseFrame,
    sseRetryFrame,
    ssePingFrame,
} from "../../src/server/app/sse.ts";

test("frames carry an id only when given, JSON data, and a blank-line terminator", () => {
    expect(sseFrame({ event: "server", data: { type: "repositories" } })).toBe(
        'event: server\ndata: {"type":"repositories"}\n\n',
    );
    expect(sseFrame({ id: 7, event: "record", data: { a: 1 } })).toBe(
        'id: 7\nevent: record\ndata: {"a":1}\n\n',
    );
});

test("the retry hint and keep-alive comment are fixed frames", () => {
    expect(sseRetryFrame).toBe("retry: 2000\n\n");
    expect(ssePingFrame).toBe(": ping\n\n");
});

test("Last-Event-ID resumes after that line index; anything else starts at zero", () => {
    expect(replayStartFor(null)).toBe(0);
    expect(replayStartFor("41")).toBe(42);
    expect(replayStartFor("")).toBe(0);
    expect(replayStartFor("-3")).toBe(0);
    expect(replayStartFor("abc")).toBe(0);
});

test("records are indexed by their line in events.jsonl, from the requested index", () => {
    const text = '{"n":0}\n{"n":1}\n{"n":2}\n';
    const page = readEventLines(text, 1);
    expect(page.lineCount).toBe(3);
    expect(page.records).toEqual([
        { index: 1, record: { n: 1 } },
        { index: 2, record: { n: 2 } },
    ]);
});

test("an unterminated final line is ignored until its newline is written", () => {
    const partial = '{"n":0}\n{"n":1';
    expect(readEventLines(partial, 0)).toEqual({
        lineCount: 1,
        records: [{ index: 0, record: { n: 0 } }],
    });
    const complete = `${partial}}\n`;
    expect(readEventLines(complete, 0).lineCount).toBe(2);
});

test("an empty log has no lines and a corrupt terminated line keeps its index", () => {
    expect(readEventLines("", 0)).toEqual({ lineCount: 0, records: [] });
    const page = readEventLines('not json\n{"ok":true}\n', 0);
    expect(page.lineCount).toBe(2);
    expect(page.records).toEqual([{ index: 1, record: { ok: true } }]);
});