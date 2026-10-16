import { describe, expect, test } from "bun:test";
import type { RunControlCommand as ServerCommand } from "../../src/run/ports.ts";
import type { RunView } from "../../src/server/ports.ts";
import {
    effectiveCap,
    enabledControls,
    issueCounts,
    type RunControlCommand,
    runStatusLabel,
} from "../src/projection/run-status.ts";
import {
    emptyProjection,
    type IssueState,
    type IssueView,
    type RunProjection,
} from "../src/projection/run.ts";

// The browser restates the command type; these fail to compile if the two drift.
const _toBrowser = (command: ServerCommand): RunControlCommand => command;
const _toServer = (command: RunControlCommand): ServerCommand => command;
void _toBrowser;
void _toServer;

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

const withIssues = (
    states: ReadonlyArray<IssueState>,
    overrides: Partial<RunProjection> = {},
): RunProjection => {
    const issues: Record<number, IssueView> = {};
    states.forEach((state, index) => {
        issues[index + 1] = {
            number: index + 1,
            title: `Issue ${index + 1}`,
            state,
            blockers: [],
            working: false,
            sessionIds: [],
            usage: emptyProjection().usage,
        };
    });
    return {
        ...emptyProjection(),
        issues,
        issueOrder: states.map((_, index) => index + 1),
        ...overrides,
    };
};

describe("run controls", () => {
    test("a running run can pause, stop and end; Resume waits for a hold", () => {
        expect(enabledControls(view(), false)).toEqual({
            pause: true,
            resume: false,
            stop: true,
            end: true,
        });
    });

    test("Resume clears a stall on a running run", () => {
        expect(enabledControls(view(), true).resume).toBe(true);
    });

    test("a paused run resumes, stops or ends", () => {
        expect(enabledControls(view({ phase: "paused" }), false)).toEqual({
            pause: false,
            resume: true,
            stop: true,
            end: true,
        });
    });

    test("Pause and Resume are disabled while stopping; only End remains", () => {
        expect(enabledControls(view({ phase: "stopping" }), true)).toEqual({
            pause: false,
            resume: false,
            stop: false,
            end: true,
        });
    });

    test("an interrupted run resumes or ends", () => {
        expect(
            enabledControls(
                view({ status: "interrupted", live: false, phase: undefined }),
                false,
            ),
        ).toEqual({ pause: false, resume: true, stop: false, end: true });
    });

    test("an ended, finished or absent run has no controls", () => {
        const none = { pause: false, resume: false, stop: false, end: false };
        expect(enabledControls(view({ phase: "ended" }), false)).toEqual(none);
        expect(
            enabledControls(
                view({ status: "complete", live: false, phase: undefined }),
                false,
            ),
        ).toEqual(none);
        expect(enabledControls(undefined, false)).toEqual(none);
    });
});

describe("run status", () => {
    test("names the live phase, a stall, an interruption and a finished run", () => {
        const run = emptyProjection();
        expect(runStatusLabel(run, view())).toBe("Running");
        expect(
            runStatusLabel(
                {
                    ...run,
                    stalls: {
                        config: { fault: "config", message: "m", at: "t" },
                    },
                },
                view(),
            ),
        ).toBe("Stalled");
        expect(runStatusLabel(run, view({ phase: "paused" }))).toBe("Paused");
        expect(runStatusLabel(run, view({ phase: "stopping" }))).toBe(
            "Stopping",
        );
        expect(
            runStatusLabel(run, view({ status: "interrupted", live: false })),
        ).toBe("Interrupted");
        expect(runStatusLabel({ ...run, status: "succeeded" })).toBe(
            "Finished",
        );
        expect(runStatusLabel({ ...run, status: "failed" })).toBe("Failed");
        expect(runStatusLabel(run)).toBe("Unfinished");
    });

    test("counts issues per state in a fixed order, skipping empty states", () => {
        const run = withIssues([
            "running",
            "hand-off",
            "queued",
            "running",
            "awaiting-merge",
        ]);
        expect(issueCounts(run)).toEqual([
            { state: "queued", label: "queued", count: 1 },
            { state: "running", label: "running", count: 2 },
            { state: "awaiting-merge", label: "awaiting merge", count: 1 },
            { state: "hand-off", label: "handed off", count: 1 },
        ]);
    });

    test("the effective cap is the smaller of concurrency and the global cap", () => {
        expect(effectiveCap({ concurrency: 3, maxIssuesInFlight: 2 })).toBe(2);
        expect(effectiveCap({ concurrency: 1, maxIssuesInFlight: 4 })).toBe(1);
    });
});