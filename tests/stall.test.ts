import { describe, expect, test } from "bun:test";

import type { Clock } from "../src/run/ports.ts";
import { makeRunControl } from "../src/run/app/run-control.ts";
import type { ProgressUpdate } from "../src/progress/ports.ts";
import { makeProgressCoordinator } from "../src/progress/adapters/coordinator.ts";
import { makeFakeHarness } from "./shared/fake-harness.ts";
import { makeTestProgressRecorder } from "./shared/progress-recorder.ts";
import {
    BACKOFF_BASE_MS,
    BACKOFF_MAX_MS,
    CONTINUE_PROMPT,
    makeStallTracker,
    nextResetAt,
    recoveryDelay,
    RESET_MARGIN_MS,
} from "../src/workflow/app/stall.ts";
import type { HarnessFailure, SessionRequest } from "../src/harness/ports.ts";

/** A clock whose sleeps resolve at once and are recorded for inspection. */
const recordingClock = (now: string) => {
    const sleeps: number[] = [];
    const clock: Clock = {
        now: () => new Date(now),
        sleep: async (milliseconds) => {
            sleeps.push(milliseconds);
        },
    };
    return { clock, sleeps };
};

const settleTurns = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 0));

const waitUntil = async (condition: () => boolean): Promise<void> => {
    for (let turn = 0; turn < 500 && !condition(); turn += 1) {
        await settleTurns();
    }
    if (!condition()) throw new Error("The expected state never occurred.");
};

const request: SessionRequest = {
    role: "implementer",
    issue: 42,
    harness: "claude",
    prompt: "Implement the issue.",
    directory: "/repo",
    access: "safe",
    timeoutMs: 60_000,
};

const transient = (
    harnessSessionID?: string,
    resetHint?: string,
): HarnessFailure => ({
    kind: "transient",
    message: "You've hit your session limit",
    ...(harnessSessionID === undefined ? {} : { harnessSessionID }),
    ...(resetHint === undefined ? {} : { resetHint }),
});

const model: HarnessFailure = { kind: "model", message: "Unknown model x" };

/** Local-time instants, so reset hints resolve the same on any machine. */
const noon = new Date(2026, 8, 11, 12, 0, 0).toISOString();

describe("nextResetAt", () => {
    const now = new Date(2026, 8, 11, 12, 0, 0);

    test("reads a clock time later the same day", () => {
        expect(nextResetAt("3:10pm", now)).toEqual(
            new Date(2026, 8, 11, 15, 10, 0),
        );
        expect(nextResetAt("9 PM", now)).toEqual(
            new Date(2026, 8, 11, 21, 0, 0),
        );
    });

    test("rolls a time already passed over to the next day", () => {
        expect(nextResetAt("9am", now)).toEqual(new Date(2026, 8, 12, 9, 0, 0));
    });

    test("reads 24-hour times and rejects text that names no time", () => {
        expect(nextResetAt("15:10", now)).toEqual(
            new Date(2026, 8, 11, 15, 10, 0),
        );
        expect(nextResetAt("soon", now)).toBeUndefined();
        expect(nextResetAt("25:00", now)).toBeUndefined();
        expect(nextResetAt("13pm", now)).toBeUndefined();
        expect(nextResetAt("3:61pm", now)).toBeUndefined();
    });
});

describe("recoveryDelay", () => {
    const now = new Date(2026, 8, 11, 12, 0, 0);

    test("probes Resume-only faults on no timer", () => {
        expect(recoveryDelay(model, 0, now)).toBeUndefined();
        expect(
            recoveryDelay(
                { kind: "checkout_unreadable", message: "x" },
                0,
                now,
            ),
        ).toBeUndefined();
    });

    test("backs off exponentially and caps the wait", () => {
        expect(recoveryDelay(transient(), 0, now)).toBe(BACKOFF_BASE_MS);
        expect(recoveryDelay(transient(), 1, now)).toBe(BACKOFF_BASE_MS * 2);
        expect(recoveryDelay(transient(), 20, now)).toBe(BACKOFF_MAX_MS);
        expect(
            recoveryDelay({ kind: "auth", message: "expired" }, 0, now),
        ).toBe(BACKOFF_BASE_MS);
    });

    test("waits for the reported reset time plus a margin", () => {
        expect(recoveryDelay(transient(undefined, "3:10pm"), 0, now)).toBe(
            3 * 60 * 60_000 + 10 * 60_000 + RESET_MARGIN_MS,
        );
    });
});

describe("the stall guard", () => {
    test("passes a failure that is not environmental straight through", async () => {
        const events: ProgressUpdate[] = [];
        const control = makeRunControl();
        const fake = makeFakeHarness({
            roles: {
                implementer: {
                    failure: { kind: "harness", message: "bad output" },
                },
            },
        });
        const tracker = makeStallTracker({
            clock: recordingClock(noon).clock,
            control,
            progress: makeTestProgressRecorder(events),
        });
        const outcome = await tracker.guard(fake.service).run(request);
        expect(outcome).toMatchObject({
            ok: false,
            failure: { kind: "harness" },
        });
        expect(fake.requests).toHaveLength(1);
        expect(events).toEqual([]);
    });

    test("a transient fault probes after its backoff by resuming the session id", async () => {
        const events: ProgressUpdate[] = [];
        const { clock, sleeps } = recordingClock(noon);
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    { failure: transient("session-1") },
                    { text: "done", harnessSessionID: "session-1" },
                ],
            },
        });
        const tracker = makeStallTracker({
            clock,
            control: makeRunControl(),
            progress: makeTestProgressRecorder(events),
        });
        const outcome = await tracker.guard(fake.service).run(request);
        expect(outcome.ok).toBe(true);
        expect(sleeps).toEqual([BACKOFF_BASE_MS]);
        expect(fake.requests[1]).toMatchObject({
            resumeSessionID: "session-1",
            prompt: CONTINUE_PROMPT,
        });
        expect(tracker.isStalled()).toBe(false);
        expect(events.map((event) => [event.status, event.details])).toEqual([
            ["started", expect.objectContaining({ fault: "transient" })],
            ["succeeded", expect.objectContaining({ fault: "transient" })],
        ]);
    });

    test("a fault that persists is probed again with a growing backoff", async () => {
        const { clock, sleeps } = recordingClock(noon);
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    { failure: transient("session-1") },
                    { failure: transient("session-1") },
                    { failure: transient("session-1") },
                    { text: "done", harnessSessionID: "session-1" },
                ],
            },
        });
        const tracker = makeStallTracker({
            clock,
            control: makeRunControl(),
            progress: makeTestProgressRecorder([]),
        });
        expect((await tracker.guard(fake.service).run(request)).ok).toBe(true);
        expect(sleeps).toEqual([
            BACKOFF_BASE_MS,
            BACKOFF_BASE_MS * 2,
            BACKOFF_BASE_MS * 4,
        ]);
        expect(fake.requests).toHaveLength(4);
    });

    test("restarts the step with a fresh session when the harness cannot resume", async () => {
        const { clock } = recordingClock(noon);
        const fake = makeFakeHarness({
            roles: {
                implementer: [
                    { failure: transient("session-1") },
                    {
                        failure: {
                            kind: "harness",
                            message: "No session with that id",
                        },
                    },
                    { text: "done" },
                ],
            },
        });
        const tracker = makeStallTracker({
            clock,
            control: makeRunControl(),
            progress: makeTestProgressRecorder([]),
        });
        const outcome = await tracker.guard(fake.service).run(request);
        expect(outcome.ok).toBe(true);
        expect(fake.requests).toHaveLength(3);
        expect(fake.requests[1]).toMatchObject({
            resumeSessionID: "session-1",
        });
        expect(fake.requests[2]?.resumeSessionID).toBeUndefined();
        expect(fake.requests[2]?.prompt).toBe(request.prompt);
    });

    test("a model fault freezes until Resume, and Resume is what probes it", async () => {
        const events: ProgressUpdate[] = [];
        const control = makeRunControl();
        const fake = makeFakeHarness({
            roles: { implementer: [{ failure: model }, { text: "done" }] },
        });
        const tracker = makeStallTracker({
            clock: recordingClock(noon).clock,
            control,
            progress: makeTestProgressRecorder(events),
        });
        const pending = tracker.guard(fake.service).run(request);
        await waitUntil(() => tracker.isStalled());
        await settleTurns();
        expect(fake.requests).toHaveLength(1);

        let released = false;
        const cleared = tracker.waitWhileStalled().then(() => {
            released = true;
        });
        await settleTurns();
        expect(released).toBe(false);

        control.resume();
        expect((await pending).ok).toBe(true);
        await cleared;
        expect(released).toBe(true);
        expect(events.map((event) => event.status)).toEqual([
            "started",
            "succeeded",
        ]);
    });

    test("Stop on a frozen session ends it aborted at once, and the issue is marked cut", async () => {
        const events: ProgressUpdate[] = [];
        const control = makeRunControl();
        const fake = makeFakeHarness({
            roles: { implementer: [{ failure: model }] },
        });
        const tracker = makeStallTracker({
            clock: recordingClock(noon).clock,
            control,
            progress: makeTestProgressRecorder(events),
        });
        const pending = tracker.guard(fake.service).run(request);
        await waitUntil(() => tracker.isStalled());
        control.stop();
        const outcome = await pending;
        expect(outcome).toMatchObject({
            ok: false,
            failure: { kind: "aborted" },
        });
        expect(tracker.wasCutByStop(42)).toBe(true);
        expect(tracker.isStalled()).toBe(false);
        expect(fake.requests).toHaveLength(1);
        expect(events.map((event) => event.status)).toEqual([
            "started",
            "info",
        ]);
    });

    test("a session that starts while the run is stopped is cut before it waits", async () => {
        const control = makeRunControl();
        control.stop();
        const fake = makeFakeHarness({
            roles: { implementer: [{ failure: model }] },
        });
        const tracker = makeStallTracker({
            clock: recordingClock(noon).clock,
            control,
            progress: makeTestProgressRecorder([]),
        });
        const outcome = await tracker.guard(fake.service).run(request);
        expect(outcome).toMatchObject({
            ok: false,
            failure: { kind: "aborted" },
        });
        expect(tracker.isStalled()).toBe(false);
    });
});

describe("run control resume notifications", () => {
    test("Resume notifies resume listeners even on a running run", () => {
        const control = makeRunControl();
        let notified = 0;
        const unsubscribe = control.subscribeResume(() => {
            notified += 1;
        });
        control.resume();
        expect(notified).toBe(1);
        unsubscribe();
        control.resume();
        expect(notified).toBe(1);
    });
});
describe("stall lines on default output", () => {
    test("default output writes stall lines to stderr and no other progress", async () => {
        const lines: string[] = [];
        const coordinator = makeProgressCoordinator({
            runId: "run-1",
            lifecycle: (text) => lines.push(text),
        });
        await coordinator.progress.emit({
            stage: "issue-queue",
            status: "info",
            message: "Issue queue ready.",
        });
        await coordinator.progress.emit({
            stage: "stall",
            status: "started",
            message: "stall started for #42: transient fault",
        });
        expect(lines).toEqual(["stall started for #42: transient fault\n"]);
    });
});