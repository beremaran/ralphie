import { describe, expect, test } from "bun:test";
import {
    applyRecord,
    projectRecords,
    type RunProjection,
} from "../src/projection/run.ts";
import {
    defaultSessionId,
    handOffCommentUrl,
    progressLabel,
    sessionGroups,
    sessionModel,
    settingsRows,
    usageLabel,
} from "../src/transcript/model.ts";

const delivered = async (): Promise<RunProjection> =>
    projectRecords(
        (
            await Bun.file(
                new URL("./fixtures/delivered-run.jsonl", import.meta.url),
            ).text()
        )
            .split("\n")
            .filter((line) => line !== "")
            .map((line, index) => ({
                index,
                record: JSON.parse(line) as unknown,
            })),
    );

const sessionRecord = (
    sessionID: string,
    event: Record<string, unknown>,
    overrides: Record<string, unknown> = {},
) => ({
    type: "session_event",
    sessionID,
    directory: "/work",
    harness: "claude",
    role: "fixer",
    issue: 10,
    event,
    ...overrides,
});

const withRecords = (
    run: RunProjection,
    records: ReadonlyArray<unknown>,
): RunProjection =>
    records.reduce<RunProjection>(
        (next, record, offset) =>
            applyRecord(next, { index: run.lastIndex + 1 + offset, record }),
        run,
    );

describe("session chips", () => {
    test("group an issue's sessions by the attempt they started in", async () => {
        const run = await delivered();
        expect(
            sessionGroups(run, run.issues[10]!).map((group) => ({
                label: group.label,
                sessions: group.sessions.map((session) => session.id),
            })),
        ).toEqual([
            {
                label: "Attempt 1",
                sessions: ["s-impl-10", "s-std-10", "s-spec-10"],
            },
        ]);
    });

    test("put sessions from before the first attempt in their own group", async () => {
        const run = withRecords(await delivered(), [
            sessionRecord(
                "s-triage-11",
                { type: "session_started" },
                { issue: 11, role: "triager" },
            ),
        ]);
        expect(sessionGroups(run, run.issues[11]!)).toMatchObject([
            { attempt: 0, label: "Before implementation" },
        ]);
    });

    test("name the harness and, when known, the model", async () => {
        const run = await delivered();
        expect(sessionModel(run.sessions["s-impl-10"]!)).toBe("claude/opus");
        const unknown = { ...run.sessions["s-impl-10"]!, model: undefined };
        expect(sessionModel(unknown)).toBe("claude");
    });

    test("sum tokens, and cost when one was reported", async () => {
        const run = await delivered();
        expect(usageLabel(run.sessions["s-impl-10"]!.usage)).toBe(
            "1,850 tokens · $0.38",
        );
        expect(usageLabel(run.sessions["s-std-10"]!.usage)).toBe("340 tokens");
        expect(usageLabel(run.sessions["s-spec-10"]!.usage)).toBeUndefined();
    });
});

describe("the default session", () => {
    test("is the latest session once none is working", async () => {
        const run = await delivered();
        expect(defaultSessionId(run, run.issues[10]!)).toBe("s-spec-10");
    });

    test("is the working session while one works", async () => {
        const run = withRecords(await delivered(), [
            sessionRecord("s-fix-10", { type: "session_started" }),
            sessionRecord("s-fix-10", { type: "session_finished" }),
            sessionRecord("s-work-10", { type: "session_started" }),
            sessionRecord("s-late-10", { type: "session_started" }),
            sessionRecord("s-late-10", { type: "session_finished" }),
        ]);
        expect(defaultSessionId(run, run.issues[10]!)).toBe("s-work-10");
    });

    test("is absent for an issue with no sessions", async () => {
        const run = await delivered();
        expect(defaultSessionId(run, run.issues[11]!)).toBeUndefined();
    });
});

describe("the issue header", () => {
    test("shows the attempt and review round with their limits", async () => {
        const run = await delivered();
        expect(progressLabel(run.issues[10]!)).toBe("attempt 1/2 · round 1/3");
        expect(progressLabel(run.issues[12]!)).toBe("attempt 1/2");
        expect(progressLabel(run.issues[11]!)).toBeUndefined();
    });

    test("leaves out a limit no record named", async () => {
        const run = await delivered();
        const issue = { ...run.issues[10]!, attempt: { current: 2 } };
        expect(progressLabel(issue)).toBe("attempt 2 · round 1/3");
    });

    test("links the hand-off comment's issue thread on GitHub", async () => {
        const run = await delivered();
        expect(handOffCommentUrl(run, run.issues[12]!)).toBe(
            "https://github.com/acme/widgets/issues/12",
        );
        expect(handOffCommentUrl(run, run.issues[10]!)).toBeUndefined();
    });

    test("links the exact comment once its publish record named one", async () => {
        const run = await delivered();
        const issue = {
            ...run.issues[12]!,
            handOff: { ...run.issues[12]!.handOff!, commentId: 7 },
        };
        expect(handOffCommentUrl(run, issue)).toBe(
            "https://github.com/acme/widgets/issues/12#issuecomment-7",
        );
    });
});

describe("the settings disclosure", () => {
    test("lists the run-start role assignments, highlighting changed keys", async () => {
        const run = await delivered();
        const rows = settingsRows(run, run.issues[12]!);
        expect(rows.find((row) => row.key === "roles.implementer")).toEqual({
            key: "roles.implementer",
            value: "claude/opus · high",
            changed: true,
        });
        expect(rows.find((row) => row.key === "roles.fixer")).toEqual({
            key: "roles.fixer",
            value: "claude/opus",
            changed: false,
        });
        expect(rows.find((row) => row.key === "reviewRounds")).toEqual({
            key: "reviewRounds",
            changed: true,
        });
    });

    test("marks nothing changed for an issue that ran with the run-start settings", async () => {
        const run = await delivered();
        expect(
            settingsRows(run, run.issues[10]!).filter((row) => row.changed),
        ).toEqual([]);
    });
});