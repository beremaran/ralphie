import { describe, expect, test } from "bun:test";

import {
    makeRunControl,
    reduceRunControl,
    initialRunControlState,
} from "../../src/run/app/run-control.ts";
import type { RunControlState } from "../../src/run/ports.ts";

const apply = (
    state: RunControlState,
    command: "pause" | "resume" | "stop" | "end",
) => reduceRunControl(state, command);

describe("reduceRunControl", () => {
    test("a new run is running and has no stop requested", () => {
        expect(initialRunControlState).toEqual({
            phase: "running",
            stopRequested: false,
        });
    });

    test("pause and resume toggle a running run", () => {
        const paused = apply(initialRunControlState, "pause");
        expect(paused.ok && paused.state.phase).toBe("paused");
        const resumed = apply(
            paused.ok ? paused.state : initialRunControlState,
            "resume",
        );
        expect(resumed.ok && resumed.state.phase).toBe("running");
    });

    test("pause is idempotent and resume on a running run is a no-op", () => {
        const paused = apply(initialRunControlState, "pause");
        if (!paused.ok) throw new Error("pause should be accepted");
        expect(apply(paused.state, "pause")).toEqual({
            ok: true,
            state: paused.state,
        });
        expect(apply(initialRunControlState, "resume")).toEqual({
            ok: true,
            state: initialRunControlState,
        });
    });

    test("stop moves a running run to stopping and records the request", () => {
        const stopped = apply(initialRunControlState, "stop");
        expect(stopped).toEqual({
            ok: true,
            state: { phase: "stopping", stopRequested: true },
        });
    });

    test("stop on a paused run thaws it into stopping", () => {
        const paused = apply(initialRunControlState, "pause");
        if (!paused.ok) throw new Error("pause should be accepted");
        const stopped = apply(paused.state, "stop");
        expect(stopped.ok && stopped.state).toEqual({
            phase: "stopping",
            stopRequested: true,
        });
    });

    test("pause and resume are rejected while stopping", () => {
        const stopping = apply(initialRunControlState, "stop");
        if (!stopping.ok) throw new Error("stop should be accepted");
        expect(apply(stopping.state, "pause")).toEqual({
            ok: false,
            reason: "stopping",
        });
        expect(apply(stopping.state, "resume")).toEqual({
            ok: false,
            reason: "stopping",
        });
    });

    test("stop is idempotent while stopping", () => {
        const stopping = apply(initialRunControlState, "stop");
        if (!stopping.ok) throw new Error("stop should be accepted");
        expect(apply(stopping.state, "stop")).toEqual({
            ok: true,
            state: stopping.state,
        });
    });

    test("end from any live phase ends the run and keeps the stop request", () => {
        const stopping = apply(initialRunControlState, "stop");
        if (!stopping.ok) throw new Error("stop should be accepted");
        expect(apply(initialRunControlState, "end")).toEqual({
            ok: true,
            state: { phase: "ended", stopRequested: false },
        });
        expect(apply(stopping.state, "end")).toEqual({
            ok: true,
            state: { phase: "ended", stopRequested: true },
        });
    });

    test("an ended run rejects every control except end", () => {
        const ended = apply(initialRunControlState, "end");
        if (!ended.ok) throw new Error("end should be accepted");
        for (const command of ["pause", "resume", "stop"] as const) {
            expect(apply(ended.state, command)).toEqual({
                ok: false,
                reason: "ended",
            });
        }
        expect(apply(ended.state, "end")).toEqual({
            ok: true,
            state: ended.state,
        });
    });
});

describe("makeRunControl", () => {
    test("waitWhilePaused holds until resume", async () => {
        const control = makeRunControl();
        control.pause();
        let released = false;
        const held = control.waitWhilePaused().then(() => {
            released = true;
        });
        await Promise.resolve();
        expect(released).toBe(false);
        control.resume();
        await held;
        expect(released).toBe(true);
    });

    test("waitWhilePaused releases on stop and on end, not while running", async () => {
        const stopping = makeRunControl();
        stopping.pause();
        const heldByStop = stopping.waitWhilePaused();
        stopping.stop();
        await heldByStop;

        const ending = makeRunControl();
        ending.pause();
        const heldByEnd = ending.waitWhilePaused();
        ending.end();
        await heldByEnd;

        const running = makeRunControl();
        await running.waitWhilePaused();
    });

    test("end aborts the signal; pause, resume and stop never do", () => {
        const control = makeRunControl();
        control.pause();
        control.resume();
        control.stop();
        expect(control.signal.aborted).toBe(false);
        control.end();
        expect(control.signal.aborted).toBe(true);
    });

    test("subscribers hear accepted changes only", () => {
        const control = makeRunControl();
        const seen: string[] = [];
        const unsubscribe = control.subscribe((state) =>
            seen.push(state.phase),
        );
        control.resume();
        control.pause();
        control.pause();
        control.stop();
        control.pause();
        unsubscribe();
        control.end();
        expect(seen).toEqual(["paused", "stopping"]);
    });

    test("a rejected command returns its reason and leaves the state alone", () => {
        const control = makeRunControl();
        control.stop();
        expect(control.pause()).toEqual({ ok: false, reason: "stopping" });
        expect(control.snapshot()).toEqual({
            phase: "stopping",
            stopRequested: true,
        });
    });
});