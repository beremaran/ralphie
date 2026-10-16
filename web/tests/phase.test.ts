import { describe, expect, test } from "bun:test";
import type { RunView } from "../../src/server/ports.ts";
import { classifyRun } from "../src/projection/phase.ts";

const view = (overrides: Partial<RunView> = {}): RunView => ({
    runId: "run-1",
    repository: "acme/one",
    status: "active",
    live: true,
    phase: "running",
    stopRequested: false,
    updatedAt: 1,
    ...overrides,
});

describe("the run classification", () => {
    test("has no classification without a run view", () => {
        expect(classifyRun(undefined)).toBeUndefined();
    });

    test("puts an interruption before the phase, live or not", () => {
        expect(
            classifyRun(
                view({ status: "interrupted", live: false, phase: undefined }),
            ),
        ).toBe("interrupted");
        expect(
            classifyRun(
                view({ status: "interrupted", live: true, phase: "paused" }),
            ),
        ).toBe("interrupted");
    });

    test("puts not being live before any phase", () => {
        expect(
            classifyRun(
                view({ status: "complete", live: false, phase: undefined }),
            ),
        ).toBe("inactive");
        expect(
            classifyRun(
                view({ status: "complete", live: false, phase: "ended" }),
            ),
        ).toBe("inactive");
    });

    test("names the live phases, defaulting to running", () => {
        expect(classifyRun(view({ phase: "paused" }))).toBe("paused");
        expect(classifyRun(view({ phase: "stopping" }))).toBe("stopping");
        expect(classifyRun(view({ phase: "ended" }))).toBe("ended");
        expect(classifyRun(view({ phase: "running" }))).toBe("running");
        expect(classifyRun(view({ phase: undefined }))).toBe("running");
    });
});