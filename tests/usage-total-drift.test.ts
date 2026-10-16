import { expect, test } from "bun:test";
import { summarizeRun } from "../src/server/app/run-summary.ts";
import {
    addUsage,
    type Usage,
    zeroUsage,
} from "../web/src/projection/transcript.ts";

/**
 * The server sums a run's usage in `run-summary.ts`; the browser sums it again
 * in the projection. The two implementations must stay in lockstep, so this
 * sums one set of usage events both ways and pins the hand-computed total.
 */

type UsageEvent = Parameters<typeof addUsage>[1];

const events: ReadonlyArray<UsageEvent> = [
    {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 50,
        costUsd: 0.25,
    },
    { inputTokens: 500, outputTokens: 100, costUsd: 0.125 },
    { inputTokens: 300, outputTokens: 40 },
    { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 7 },
];

const record = (event: UsageEvent, index: number): string =>
    JSON.stringify({
        type: "session_event",
        sessionID: `s-${index}`,
        directory: "/work",
        harness: "claude",
        role: "implementer",
        issue: 1,
        event: { type: "usage", ...event },
    });

test("the browser and the server sum the same usage events to the same total", () => {
    // `events.jsonl` is newline-terminated per record; the server reader ignores a partial last line.
    const lines = `${events.map(record).join("\n")}\n`;
    const server = summarizeRun({ kind: "missing" }, lines).usage;
    const browser = events.reduce<Usage>(addUsage, zeroUsage);
    expect(browser).toEqual(server);
    expect(server).toEqual({
        inputTokens: 1900,
        outputTokens: 350,
        cacheReadTokens: 50,
        cacheWriteTokens: 7,
        costUsd: 0.375,
    });
});