import { describe, expect, test } from "bun:test";

import { exitSummary } from "../../src/progress/adapters/exit-summary.ts";

describe("interactive exit summary", () => {
    test("names the run outcome, every issue needing a look, and the log", () => {
        const summary = exitSummary({
            runId: "run-1",
            runMessage: "Run completed: 1 completed, 1 hand-off, 1 failed.",
            queue: [
                { number: 1, title: "Done", status: "completed" },
                { number: 2, title: "Blocked", status: "hand-off" },
                { number: 3, title: "Broken", status: "failed" },
                { number: 4, title: "Skipped", status: "skipped" },
            ],
            issueMessages: new Map([
                [1, "Issue #1 completed."],
                [2, "Issue #2 handed off to needs-info:\nwhy"],
            ]),
            eventLogPath: "/state/ralphie/runs/run-1/events.jsonl",
        });
        expect(summary).toBe(
            [
                "Ralphie run run-1: Run completed: 1 completed, 1 hand-off, 1 failed.",
                "  #2 hand-off: Issue #2 handed off to needs-info: why",
                "  #3 failed: Broken",
                "Run log: /state/ralphie/runs/run-1/events.jsonl",
                "",
            ].join("\n"),
        );
    });

    test("clips long messages to one line", () => {
        const summary = exitSummary({
            runId: "run-1",
            queue: [{ number: 2, title: "T", status: "failed" }],
            issueMessages: new Map([[2, "x".repeat(500)]]),
        });
        const issueLine = summary.split("\n")[1] ?? "";
        expect(issueLine.length).toBeLessThan(220);
        expect(issueLine.endsWith("…")).toBe(true);
    });
});