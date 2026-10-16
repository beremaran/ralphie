import { describe, expect, test } from "bun:test";
import { runBanner } from "../src/projection/banner.ts";
import { blockerTree } from "../src/projection/blockers.ts";
import {
    applyRecord,
    emptyProjection,
    projectRecords,
    type RunProjection,
} from "../src/projection/run.ts";
import type { SessionEventRecord as BrowserSessionRecord } from "../src/projection/records.ts";
import type { Usage } from "../src/projection/transcript.ts";
import type { SessionEventRecord } from "../../src/run/ports.ts";
import type { UsageTotal } from "../../src/server/ports.ts";

// The browser restates the session record type; these fail to compile if the two drift.
const _toBrowser = (record: SessionEventRecord): BrowserSessionRecord => record;
const _toServer = (record: BrowserSessionRecord): SessionEventRecord => record;

// The browser also restates the usage total; these fail to compile if the two drift.
const _usageToBrowser = (usage: UsageTotal): Usage => usage;
const _usageToServer = (usage: Usage): UsageTotal => usage;
void _toBrowser;
void _toServer;
void _usageToBrowser;
void _usageToServer;

const fixture = async (name: string) =>
    (await Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).text())
        .split("\n")
        .filter((line) => line !== "")
        .map((line, index) => ({
            index,
            record: JSON.parse(line) as unknown,
        }));

const delivered = () => fixture("delivered-run.jsonl");

/** The records up to and including the first whose message starts with `prefix`. */
const until = async (prefix: string) => {
    const records = await delivered();
    const end = records.findIndex(
        ({ record }) =>
            typeof record === "object" &&
            record !== null &&
            "message" in record &&
            String(record.message).startsWith(prefix),
    );
    return records.slice(0, end + 1);
};

describe("a recorded delivered run", () => {
    test("names the run, its repository and its timestamps", async () => {
        const run = projectRecords(await delivered());
        expect(run).toMatchObject({
            runId: "run-1",
            repository: "acme/widgets",
            status: "succeeded",
            startedAt: "2026-10-14T09:00:00.000Z",
            endedAt: "2026-10-14T09:24:00.000Z",
            updatedAt: "2026-10-14T09:24:00.000Z",
            lastIndex: 38,
        });
    });

    test("lists the queued issues in queue order with their final states", async () => {
        const run = projectRecords(await delivered());
        expect(
            run.issueOrder.map((number) => {
                const issue = run.issues[number]!;
                return [issue.number, issue.title, issue.state];
            }),
        ).toEqual([
            [10, "Add the widget API", "awaiting-merge"],
            [11, "Document the widget API", "blocked"],
            [12, "Unclear request", "hand-off"],
        ]);
        expect(run.issues[10]!.startedAt).toBe("2026-10-14T09:00:03.000Z");
        expect(run.issues[10]!.finishedAt).toBe("2026-10-14T09:09:00.000Z");
    });

    test("nests a blocked issue under its first in-run blocker and lists the others", async () => {
        const run = projectRecords(await delivered());
        expect(run.issues[11]!.blockers).toEqual([10, 12]);
        expect(blockerTree(run)).toEqual([
            {
                issue: 10,
                alsoBlockedBy: [],
                children: [{ issue: 11, alsoBlockedBy: [12], children: [] }],
            },
            { issue: 12, alsoBlockedBy: [], children: [] },
        ]);
    });

    test("groups each issue's sessions by attempt with role, harness and model", async () => {
        const run = projectRecords(await delivered());
        expect(run.issues[10]!.sessionIds).toEqual([
            "s-impl-10",
            "s-std-10",
            "s-spec-10",
        ]);
        expect(run.sessions["s-impl-10"]).toMatchObject({
            issue: 10,
            role: "implementer",
            harness: "claude",
            model: "opus",
            effort: "high",
            attempt: 1,
            working: false,
            startedAt: "2026-10-14T09:00:04.000Z",
        });
        expect(run.sessions["s-impl-10"]!.round).toBeUndefined();
        expect(run.sessions["s-std-10"]).toMatchObject({
            role: "standards-reviewer",
            harness: "codex",
            model: "gpt-5",
            attempt: 1,
            round: 1,
        });
    });

    test("does not guess a model whose setting changed during the run", async () => {
        const run = projectRecords(await delivered());
        expect(run.sessions["s-impl-12"]!.model).toBeUndefined();
        expect(run.sessions["s-impl-12"]!.harness).toBe("claude");
    });

    test("folds a session's events into transcript blocks", async () => {
        const run = projectRecords(await delivered());
        expect(run.sessions["s-impl-10"]!.blocks).toEqual([
            {
                id: "s-impl-10:0",
                kind: "thinking",
                text: "Planning the API.",
                done: true,
            },
            {
                id: "s-impl-10:1",
                kind: "text",
                text: "I'll add the endpoint.",
                done: true,
            },
            {
                id: "s-impl-10:2",
                kind: "tool",
                callId: "call-1",
                name: "Bash",
                input: { command: "bun test" },
                result: { output: "12 pass", isError: false },
            },
        ]);
    });

    test("sums usage per session, issue and run, with cost only where reported", async () => {
        const run = projectRecords(await delivered());
        expect(run.sessions["s-impl-10"]!.usage).toEqual({
            inputTokens: 1500,
            outputTokens: 300,
            cacheReadTokens: 50,
            cacheWriteTokens: 0,
            costUsd: 0.375,
        });
        expect(run.sessions["s-std-10"]!.usage.costUsd).toBeUndefined();
        expect(run.issues[10]!.usage).toEqual({
            inputTokens: 1800,
            outputTokens: 340,
            cacheReadTokens: 50,
            cacheWriteTokens: 0,
            costUsd: 0.375,
        });
        expect(run.usage).toMatchObject({
            inputTokens: 1900,
            outputTokens: 350,
            costUsd: 0.375,
        });
    });

    test("tracks the attempt, the review round and the pull request", async () => {
        const run = projectRecords(await delivered());
        expect(run.issues[10]).toMatchObject({
            attempt: { current: 1, max: 2 },
            round: { current: 1, max: 3 },
            pullRequest: {
                number: 31,
                url: "https://github.com/acme/widgets/pull/31",
            },
        });
    });

    test("records a hand-off's label, reason and comment", async () => {
        const run = projectRecords(await delivered());
        expect(run.issues[12]!.handOff).toEqual({
            label: "needs-info",
            reason: "missing_information",
            summary: "The request names no endpoint.",
            evidence: ["The body is one line."],
            questions: ["Which endpoint should change?"],
            at: "2026-10-14T09:22:30.000Z",
        });
    });

    test("folds the published comment id from the hand-off publish record", () => {
        const handOffRecord = {
            stage: "hand-off",
            status: "hand-off",
            message:
                "Issue #12 handed off to needs-info (missing_information): The request names no endpoint.",
            issue: { number: 12, title: "Unclear request" },
            details: {
                reason: "missing_information",
                summary: "The request names no endpoint.",
                evidence: ["The body is one line."],
                questions: ["Which endpoint should change?"],
                queuePosition: 1,
            },
            runId: "run-1",
            timestamp: "2026-10-14T09:22:30.000Z",
        };
        const publishRecord = (details: Record<string, unknown>) => ({
            stage: "hand-off",
            status: "succeeded",
            message: "Issue #12 handed off to needs-info (created comment).",
            issue: { number: 12, title: "Hand-off" },
            details,
            runId: "run-1",
            timestamp: "2026-10-14T09:22:32.000Z",
        });
        const run = projectRecords(
            [handOffRecord, publishRecord({ commentId: 7 })].map(
                (record, index) => ({ index, record }),
            ),
        );
        expect(run.issues[12]!.handOff?.commentId).toBe(7);
        const withoutId = projectRecords(
            [handOffRecord, publishRecord({})].map((record, index) => ({
                index,
                record,
            })),
        );
        expect(withoutId.issues[12]!.handOff?.commentId).toBeUndefined();
    });

    test("lists the settings keys that differ from run start", async () => {
        const run = projectRecords(await delivered());
        expect(run.issues[10]!.settingsChanged).toEqual([]);
        expect(run.issues[12]!.settingsChanged).toEqual([
            "reviewRounds",
            "roles.implementer.model",
        ]);
    });

    test("ends with no banner and nothing working", async () => {
        const run = projectRecords(await delivered());
        expect(runBanner(run)).toBeUndefined();
        expect(Object.values(run.sessions).some((s) => s.working)).toBe(false);
    });
});

describe("a run in progress", () => {
    test("marks the working session and its issue", async () => {
        const run = projectRecords(await until("Implementing issue #10"));
        const next = applyRecord(run, {
            index: 99,
            record: {
                type: "session_event",
                sessionID: "s-impl-10",
                directory: "/work",
                harness: "claude",
                role: "implementer",
                issue: 10,
                event: { type: "session_started" },
            },
        });
        expect(next.sessions["s-impl-10"]!.working).toBe(true);
        expect(next.issues[10]).toMatchObject({
            state: "running",
            working: true,
        });
        expect(run.sessions["s-impl-10"]).toBeUndefined();
    });

    test("keeps an open text block open until its closing fragment", async () => {
        const records = await until("Implementing issue #10");
        const run = projectRecords([
            ...records,
            ...["Plan", "ning"].map((text, offset) => ({
                index: 100 + offset,
                record: {
                    type: "session_event",
                    sessionID: "s",
                    directory: "/w",
                    harness: "pi",
                    role: "implementer",
                    issue: 10,
                    event: {
                        type: "assistant_text",
                        kind: "text",
                        text,
                        done: false,
                    },
                },
            })),
        ]);
        expect(run.sessions.s!.blocks).toEqual([
            { id: "s:0", kind: "text", text: "Planning", done: false },
        ]);
    });

    test("shows a stalled banner and a stalled issue while a stall lasts", async () => {
        const run = projectRecords(await until("stall started"));
        expect(run.issues[12]!.state).toBe("stalled");
        expect(runBanner(run)).toEqual({
            kind: "stalled",
            fault: "transient",
            message:
                "stall started for #12: transient fault, the session is frozen. Rate limited.",
        });
        const cleared = projectRecords(await until("stall cleared"));
        expect(cleared.issues[12]!.state).toBe("running");
        expect(runBanner(cleared)).toBeUndefined();
    });

    test("takes the live run's phase and status for the banner", async () => {
        const run = projectRecords(await until("Executing #10"));
        expect(
            runBanner(run, { status: "active", live: true, phase: "paused" }),
        ).toEqual({ kind: "paused" });
        expect(
            runBanner(run, {
                status: "active",
                live: true,
                phase: "stopping",
            }),
        ).toEqual({ kind: "stopping" });
        expect(runBanner(run, { status: "interrupted", live: false })).toEqual({
            kind: "interrupted",
        });
    });

    test("ignores a record it already applied and records it cannot read", async () => {
        const records = await delivered();
        const once = projectRecords(records);
        const twice = projectRecords([
            ...records,
            ...records,
            { index: 39, record: "not a record" },
            { index: 40, record: { stage: 1 } },
        ]);
        expect({ ...twice, lastIndex: 38 }).toEqual(once);
        expect(twice.lastIndex).toBe(40);
    });

    test("is deterministic: the same records give the same view", async () => {
        const records = await delivered();
        expect(projectRecords(records)).toEqual(projectRecords(records));
    });
});

describe("the blocker tree", () => {
    const withBlocked = (
        lines: ReadonlyArray<{ issue: number; message: string }>,
    ): RunProjection => {
        let run = applyRecord(emptyProjection(), {
            index: 0,
            record: {
                stage: "issue-queue",
                status: "info",
                message: "Issue queue ready with 3 issues.",
                details: {
                    issues: [1, 2, 3].map((number) => ({
                        number,
                        title: `Issue ${number}`,
                    })),
                },
                runId: "r",
                timestamp: "2026-10-14T09:00:00.000Z",
            },
        });
        lines.forEach(({ issue, message }, offset) => {
            run = applyRecord(run, {
                index: offset + 1,
                record: {
                    stage: "issue-queue",
                    status: "skipped",
                    message,
                    issue: { number: issue, title: `Issue ${issue}` },
                    runId: "r",
                    timestamp: "2026-10-14T09:00:00.000Z",
                },
            });
        });
        return run;
    };

    test("keeps an issue blocked only outside the run at the root", () => {
        const run = withBlocked([
            { issue: 2, message: "Blocked by open issue #99." },
        ]);
        expect(blockerTree(run).map(({ issue }) => issue)).toEqual([1, 2, 3]);
        expect(blockerTree(run)[1]!.alsoBlockedBy).toEqual([]);
    });

    test("breaks a blocker cycle at the issue first in queue order", () => {
        const run = withBlocked([
            { issue: 1, message: "Blocked by open issue #2." },
            { issue: 2, message: "Blocked by open issue #1." },
        ]);
        expect(blockerTree(run)).toEqual([
            {
                issue: 1,
                alsoBlockedBy: [2],
                children: [{ issue: 2, alsoBlockedBy: [], children: [] }],
            },
            { issue: 3, alsoBlockedBy: [], children: [] },
        ]);
    });

    test("accepts blocker edges from the queue preview", () => {
        const run = withBlocked([]);
        expect(blockerTree(run, { 3: [1] })[0]!.children).toEqual([
            { issue: 3, alsoBlockedBy: [], children: [] },
        ]);
    });
});