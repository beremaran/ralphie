import { expect, test } from "bun:test";
import { makeProblemReports } from "../../src/reports/app/reports.ts";
import { collectDiagnostics } from "../../src/reports/app/diagnostics.ts";
import type {
    ProblemReport,
    ReportStore,
    ReportTracker,
    ReportWorkspace,
} from "../../src/reports/ports.ts";

const bundle = () =>
    collectDiagnostics({
        version: "1.0.0",
        commit: "local",
        repository: "owner/repo",
        runId: "run-1",
        includeTranscripts: false,
        summary: { status: "complete" },
        text: "",
    });
const make = (failure = "") => {
    const saved = new Map<string, ProblemReport>();
    const calls: string[] = [];
    const store: ReportStore = {
        list: async () => [...saved.values()],
        read: async (id) => saved.get(id),
        save: async (report) => {
            saved.set(report.id, structuredClone(report));
        },
    };
    const tracker: ReportTracker = {
        issue: async () => {
            calls.push("issue");
            return {
                number: 2,
                url: "https://github.com/beremaran/ralphie/issues/2",
            };
        },
        destination: async () => {
            calls.push("fork");
            return {
                owner: "person",
                pushUrl: "https://github.com/person/ralphie.git",
                base: "main",
            };
        },
        pullRequest: async () => {
            calls.push("pr");
            return "https://github.com/beremaran/ralphie/pull/3";
        },
    };
    const workspace: ReportWorkspace = {
        assertUncommitted: async () => {},
        reviewDiff: async () => "patch",
        prepare: async () => {
            calls.push("clone");
            return { directory: "/managed/source", branch: "report-1" };
        },
        verify: async () => {
            calls.push("verify");
            if (failure === "verify") throw new Error("check failed");
        },
        publish: async () => {
            calls.push("push");
        },
    };
    let id = 0;
    const reports = makeProblemReports({
        store,
        tracker,
        workspace,
        ids: { next: () => `report-${++id}` },
        clock: { now: () => new Date("2026-10-16"), sleep: async () => {} },
        session: async () => {
            calls.push("session");
            if (failure === "session")
                throw new Error("model failed Bearer credential123");
            return "Fixed with regression coverage";
        },
    });
    return { reports, saved, calls };
};

test("collecting and reviewing a draft has no external side effects", async () => {
    const { reports, calls } = make();
    const report = await reports.draft(bundle(), "It broke");
    expect(report.status).toBe("draft");
    expect((await reports.read(report.id))?.description).toBe("It broke");
    expect(calls).toEqual([]);
});
test("report-only works without a harness, source or model session", async () => {
    const { reports, calls } = make();
    const draft = await reports.draft(bundle(), "It broke");
    await reports.start(draft.id, { action: "report" });
    await reports.settled();
    expect(calls).toEqual(["issue"]);
    expect((await reports.read(draft.id))?.status).toBe("reported");
});
test("background fix fetches source and verifies before pushing and opening its PR", async () => {
    const { reports, calls } = make();
    const draft = await reports.draft(bundle(), "It broke");
    const queued = await reports.start(draft.id, {
        action: "fix",
        harness: "opencode",
        model: "provider/model",
    });
    expect(queued.status).toBe("queued");
    await reports.settled();
    expect(calls).toEqual([
        "issue",
        "fork",
        "clone",
        "session",
        "verify",
        "push",
        "pr",
    ]);
    expect(await reports.read(draft.id)).toMatchObject({
        status: "pr-ready",
        harness: "opencode",
        model: "provider/model",
        prUrl: "https://github.com/beremaran/ralphie/pull/3",
    });
});
test.each(["session", "verify"])(
    "%s failure preserves evidence and issue link and never pushes",
    async (failure) => {
        const { reports, calls } = make(failure);
        const draft = await reports.draft(bundle(), "It broke");
        await reports.start(draft.id, { action: "fix", harness: "codex" });
        await reports.settled();
        const report = await reports.read(draft.id);
        expect(report).toMatchObject({
            status: "failed",
            issueNumber: 2,
            bundle: bundle(),
        });
        expect(report?.failure).not.toContain("credential123");
        expect(calls).not.toContain("push");
        expect(calls).not.toContain("pr");
    },
);
test("double-clicking a report action creates only one job", async () => {
    const { reports, calls } = make();
    const draft = await reports.draft(bundle(), "It broke");
    await Promise.all([
        reports.start(draft.id, { action: "report" }),
        reports.start(draft.id, { action: "report" }),
    ]);
    await reports.settled();
    expect(calls).toEqual(["issue"]);
});
test("restart marks interrupted jobs without starting a model or losing their issue", async () => {
    const { reports, saved, calls } = make();
    const draft = await reports.draft(bundle(), "It broke");
    saved.set(draft.id, {
        ...draft,
        status: "running",
        issueUrl: "https://github.com/beremaran/ralphie/issues/2",
    });
    await reports.recover();
    expect(await reports.read(draft.id)).toMatchObject({
        status: "interrupted",
        issueUrl: "https://github.com/beremaran/ralphie/issues/2",
    });
    expect(calls).toEqual([]);
});

test("default diagnostics exclude session content, config details and other issues", () => {
    const text = [
        {
            stage: "implementation",
            status: "failed",
            issue: { number: 4 },
            message: "Error Bearer secret_token /home/person/work",
            details: { secret: "hidden" },
        },
        {
            stage: "implementation",
            issue: { number: 5 },
            message: "other issue",
        },
        {
            type: "session_event",
            issue: 4,
            event: { type: "assistant_text", text: "private source" },
        },
    ]
        .map((r) => JSON.stringify(r))
        .join("\n");
    const result = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        issue: 4,
        includeTranscripts: false,
        summary: {},
        text,
    });
    const serialized = JSON.stringify(result);
    expect(result.events).toHaveLength(1);
    for (const secret of [
        "secret_token",
        "person",
        "hidden",
        "private source",
        "other issue",
    ])
        expect(serialized).not.toContain(secret);
    expect(serialized).toContain("[REDACTED]");
});
test("opt-in transcripts redact nested credentials and malformed lines do not lose diagnostics", () => {
    const result = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        includeTranscripts: true,
        summary: {},
        text:
            "bad json\n" +
            JSON.stringify({
                type: "session_event",
                event: {
                    input: { password: "sensitive", api_key: "private" },
                    text: 'password="hunter2"',
                },
            }),
    });
    expect(result.events).toHaveLength(1);
    const serialized = JSON.stringify(result);
    for (const secret of ["sensitive", "private", "hunter2"])
        expect(serialized).not.toContain(secret);
});
test("bounded bundles keep the latest failure instead of filling up on early transcript output", () => {
    const records: unknown[] = Array.from({ length: 12 }, (_, index) => ({
        type: "session_event",
        issue: 4,
        event: { type: "assistant_text", text: `${index}:` + "x".repeat(8000) },
    }));
    records.push({
        stage: "implementation",
        status: "failed",
        message: "newest failure",
        issue: { number: 4 },
    });
    const report = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        includeTranscripts: true,
        summary: {},
        text: records.map((r) => JSON.stringify(r)).join("\n"),
    });
    expect(report.truncated).toBe(true);
    expect(report.events.at(-1)).toMatchObject({
        status: "failed",
        message: "newest failure",
    });
    expect(JSON.stringify(report.events)).not.toContain('"text":"0:');
});
test("submitted prompt evidence is opt-in and redacted like other transcript content", () => {
    const input = {
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        summary: {},
        text: JSON.stringify({
            type: "session_event",
            event: {
                type: "session_started",
                prompt: "Fix parsing; password=hunter2",
            },
        }),
    };
    expect(
        collectDiagnostics({ ...input, includeTranscripts: false }).events,
    ).toHaveLength(0);
    const included = JSON.stringify(
        collectDiagnostics({ ...input, includeTranscripts: true }).events,
    );
    expect(included).toContain("Fix parsing");
    expect(included).not.toContain("hunter2");
});
test("issue-scoped diagnostics retain evidence before unrelated session traffic", () => {
    const failure = {
        stage: "implementation",
        status: "failed",
        issue: { number: 4 },
        message: "Selected issue failed",
    };
    const other = Array.from({ length: 2001 }, () => ({
        type: "session_event",
        issue: 5,
        event: { type: "assistant_text", text: "unrelated" },
    }));
    const result = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        issue: 4,
        includeTranscripts: false,
        summary: {},
        text: [failure, ...other]
            .map((record) => JSON.stringify(record))
            .join("\n"),
    });
    expect(result.events).toEqual([
        {
            stage: "implementation",
            status: "failed",
            issue: 4,
            message: "Selected issue failed",
        },
    ]);
    expect(result.truncated).toBe(false);
});
test("default reports retain progress before more than 2000 excluded transcript records", () => {
    const progress = {
        stage: "implementation",
        status: "failed",
        message: "Failure before transcript",
    };
    const transcript = Array.from({ length: 2001 }, () => ({
        type: "session_event",
        issue: 4,
        event: { type: "assistant_text", text: "private source" },
    }));
    const result = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        includeTranscripts: false,
        summary: {},
        text: [progress, ...transcript]
            .map((record) => JSON.stringify(record))
            .join("\n"),
    });
    expect(result.events).toEqual([progress]);
    expect(JSON.stringify(result)).not.toContain("private source");
});
test("the complete bundle stays within budget when run summaries or assignments are oversized", () => {
    const result = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "one",
        includeTranscripts: false,
        summary: {
            status: "complete",
            progress: {
                outcomes: Array.from({ length: 2000 }, (_, index) => ({
                    issueNumber: index + 1,
                    kind: "completed",
                })),
            },
        },
        assignments: {
            implementer: { harness: "claude", model: '"\\'.repeat(30000) },
        },
        text: JSON.stringify({
            stage: "run",
            status: "failed",
            message: "Latest failure",
        }),
    });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(40000);
    expect(result.truncated).toBe(true);
    expect(result.events.at(-1)).toMatchObject({ message: "Latest failure" });
});