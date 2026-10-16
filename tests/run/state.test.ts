import { describe, expect, test } from "bun:test";

import { RunStateStoreLive } from "../../src/run/adapters/state.ts";
import { HARNESS_ROLES } from "../../src/harness/ports.ts";
import { RUN_STATE_VERSION, runStateSchema } from "../../src/run/state.ts";

describe("run state version", () => {
    test("rejects state written by another version without migrating it", () => {
        const parsed = runStateSchema.safeParse({
            version: RUN_STATE_VERSION - 1,
        });
        expect(parsed.success).toBe(false);
        expect(JSON.stringify(parsed.error?.issues)).toContain("version");
    });

    test("the store refuses to persist a state with a stale version", async () => {
        const stale = { version: RUN_STATE_VERSION - 1 } as never;
        await expect(
            RunStateStoreLive.save("/nonexistent/state.json", stale),
        ).rejects.toThrow("Failed to persist run state");
    });
});
describe("run outcome and controls in run state", () => {
    const base = {
        version: RUN_STATE_VERSION,
        status: "complete",
        runId: "run-1",
        repository: "owner/repo",
        branch: "web-ui",
        roles: Object.fromEntries(
            HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
        ),
        queue: { pending: [], completedIssueNumbers: [], processedCount: 0 },
        outcomes: [],
        updatedAt: "2026-10-16T00:00:00.000Z",
    };

    test("bumps the run-state version for the in-flight and interrupted contract", () => {
        expect(RUN_STATE_VERSION).toBe(19);
    });

    test("saves every in-flight issue with its step, base, worktree head and sessions", () => {
        const inFlight = [
            {
                issueNumber: 42,
                stage: "issue-execution",
                checkpoint: { branch: "main", head: "a".repeat(40) },
                worktreeHead: "b".repeat(40),
                sessions: [
                    { role: "implementer", harnessSessionID: "session-1" },
                ],
            },
            {
                issueNumber: 43,
                stage: "hand-off",
                checkpoint: { branch: "main", head: "a".repeat(40) },
            },
        ];
        expect(
            runStateSchema.safeParse({
                ...base,
                status: "interrupted",
                inFlight,
            }).success,
        ).toBe(true);
        expect(
            runStateSchema.safeParse({
                ...base,
                inFlight: [{ issueNumber: 42, stage: "issue-execution" }],
            }).success,
        ).toBe(false);
    });

    test("saves the run-scoped settings a resume keeps", () => {
        expect(
            runStateSchema.safeParse({
                ...base,
                runSettings: {
                    issueFilters: {
                        labels: ["ready-for-agent"],
                        sort: "created",
                        order: "asc",
                    },
                    handOffLabels: {
                        "needs-info": "needs-info",
                        "ready-for-human": "ready-for-human",
                        replaces: ["needs-triage"],
                    },
                },
            }).success,
        ).toBe(true);
    });

    test.each([
        [{ kind: "drained" }],
        [{ kind: "stopped" }],
        [{ kind: "ended" }],
        [{ kind: "ended", reason: "Ended from the server." }],
    ])("records the run outcome %j", (runOutcome) => {
        expect(runStateSchema.safeParse({ ...base, runOutcome }).success).toBe(
            true,
        );
    });

    test("records each issue's resolved settings, and rejects a malformed one", () => {
        const settings = {
            merge: "human",
            roles: Object.fromEntries(
                HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
            ),
            sessionLimits: { editTimeoutMs: 60_000, readOnlyTimeoutMs: 15_000 },
        };
        expect(
            runStateSchema.safeParse({
                ...base,
                issueSettings: [{ issueNumber: 42, settings }],
            }).success,
        ).toBe(true);
        expect(
            runStateSchema.safeParse({
                ...base,
                issueSettings: [
                    { issueNumber: 42, settings: { merge: "never" } },
                ],
            }).success,
        ).toBe(false);
    });

    test("rejects an unknown run outcome", () => {
        expect(
            runStateSchema.safeParse({
                ...base,
                runOutcome: { kind: "paused" },
            }).success,
        ).toBe(false);
    });

    test("records a persisted stop request", () => {
        const parsed = runStateSchema.safeParse({
            ...base,
            stopRequested: true,
        });
        expect(parsed.success && parsed.data.stopRequested).toBe(true);
    });

    test("accepts an interrupted issue outcome", () => {
        const parsed = runStateSchema.safeParse({
            ...base,
            outcomes: [
                {
                    issueNumber: 42,
                    outcome: { kind: "interrupted", reason: "Run ended." },
                },
            ],
        });
        expect(parsed.success).toBe(true);
    });
});