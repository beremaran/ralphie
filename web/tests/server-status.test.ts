import { expect, test } from "bun:test";
import type { RunView } from "../../src/server/ports.ts";
import {
    applyServerChange,
    emptyServerStatus,
    repositoryStatus,
} from "../src/projection/server-status.ts";

const run = (overrides: Partial<RunView> = {}): RunView => ({
    runId: "run-1",
    repository: "acme/one",
    status: "active",
    live: true,
    phase: "running",
    stopRequested: false,
    updatedAt: 1,
    ...overrides,
});

test("a live run gives its repository a dot named by its phase", () => {
    const status = applyServerChange(emptyServerStatus(), {
        type: "run",
        run: run({ phase: "paused" }),
    });
    expect(repositoryStatus(status, "acme/one")).toEqual({
        runId: "run-1",
        dot: "paused",
        stalled: false,
    });
    expect(repositoryStatus(status, "acme/two")).toBeUndefined();
});

test("a finished run clears the dot and its stalls", () => {
    let status = applyServerChange(emptyServerStatus(), {
        type: "run",
        run: run(),
    });
    status = applyServerChange(status, {
        type: "stall",
        runId: "run-1",
        repository: "acme/one",
        message: "stall started for #4: auth fault, the session is frozen.",
    });
    status = applyServerChange(status, {
        type: "run",
        run: run({ status: "complete", live: false, phase: "ended" }),
    });
    expect(repositoryStatus(status, "acme/one")).toBeUndefined();
    expect(status.stalls).toEqual({});
});

test("stalls start and clear per issue and for invalid settings", () => {
    let status = applyServerChange(emptyServerStatus(), {
        type: "run",
        run: run(),
    });
    const stall = (message: string) => {
        status = applyServerChange(status, {
            type: "stall",
            runId: "run-1",
            repository: "acme/one",
            message,
        });
    };
    stall("stall started for #4: auth fault, the session is frozen. x");
    stall("stall started: the settings are invalid, so no new issue starts.");
    expect(repositoryStatus(status, "acme/one")?.stalled).toBe(true);
    stall("stall cleared for #4: auth fault cleared, the session resumed.");
    expect(repositoryStatus(status, "acme/one")?.stalled).toBe(true);
    stall("stall cleared: the settings are valid again.");
    expect(repositoryStatus(status, "acme/one")?.stalled).toBe(false);
    stall("stall started for #5: model fault, the session is frozen.");
    stall(
        "stall ended for #5: the run was stopped while the model fault persisted.",
    );
    expect(repositoryStatus(status, "acme/one")?.stalled).toBe(false);
});

test("the interrupted list replaces the interrupted runs it knew", () => {
    let status = applyServerChange(emptyServerStatus(), {
        type: "interrupted",
        runs: [run({ runId: "old", status: "interrupted", live: false })],
    });
    expect(repositoryStatus(status, "acme/one")).toEqual({
        runId: "old",
        dot: "interrupted",
        stalled: false,
    });
    status = applyServerChange(status, { type: "interrupted", runs: [] });
    expect(repositoryStatus(status, "acme/one")).toBeUndefined();
});

test("server-stopping marks the server gone", () => {
    const status = applyServerChange(emptyServerStatus(), {
        type: "server-stopping",
    });
    expect(status.stopping).toBe(true);
});