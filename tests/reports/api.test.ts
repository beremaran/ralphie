import { expect, test } from "bun:test";
import { makeProblemReports } from "../../src/reports/app/reports.ts";
import { makeReportsApi } from "../../src/server/app/reports-api.ts";
import { makeServerHandler } from "../../src/server/app/http.ts";
import type { ProblemReport } from "../../src/reports/ports.ts";

const setup = () => {
    const saved = new Map<string, ProblemReport>();
    let external = 0;
    const reports = makeProblemReports({
        store: {
            read: async (id) => saved.get(id),
            list: async () => [...saved.values()],
            save: async (r) => {
                saved.set(r.id, r);
            },
        },
        tracker: {
            issue: async () => {
                external++;
                return {
                    number: 5,
                    url: "https://github.com/beremaran/ralphie/issues/5",
                };
            },
            destination: async () => {
                throw new Error("not used");
            },
            pullRequest: async () => {
                throw new Error("not used");
            },
        },
        workspace: {
            assertUncommitted: async () => {},
            reviewDiff: async () => "patch",
            prepare: async () => {
                throw new Error("not used");
            },
            verify: async () => {},
            publish: async () => {},
        },
        session: async () => "unused",
        ids: { next: () => "report-1" },
        clock: { now: () => new Date("2026-10-16"), sleep: async () => {} },
    });
    const api = makeReportsApi({
        reports,
        version: "1.0.0",
        commit: "build-sha",
        events: {
            read: async () =>
                JSON.stringify({
                    stage: "implementation",
                    status: "failed",
                    message: "No result",
                }),
        },
        runs: {
            locate: async (id) =>
                id === "run-1"
                    ? {
                          repository: "user/private",
                          view: {
                              runId: id,
                              repository: "user/private",
                              status: "complete",
                              live: false,
                              stopRequested: false,
                              updatedAt: 1,
                          },
                      }
                    : undefined,
            detail: async () => ({
                runId: "run-1",
                repository: "user/private",
                status: "complete",
                live: false,
                stopRequested: false,
                updatedAt: 1,
            }),
            saved: async () => ({ kind: "missing" }),
        },
    });
    const handler = makeServerHandler({
        api,
        port: 4000,
        token: "test-token",
        assets: { read: async () => undefined },
    });
    const request = (path: string, body?: unknown, authenticated = true) =>
        handler(
            new Request(`http://127.0.0.1:4000${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    ...(authenticated
                        ? { Cookie: "ralphie_4000=test-token" }
                        : {}),
                    Host: "127.0.0.1:4000",
                    "Content-Type": "application/json",
                    Origin: "http://127.0.0.1:4000",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
        );
    return { request, reports, saved, external: () => external };
};
test("guarded API previews locally, shares only on explicit submission, and exposes its durable result", async () => {
    const { request, reports, external } = setup();
    const preview = await request("/api/reports/preview", {
        runId: "run-1",
        description: "bad output",
    });
    expect(preview.status).toBe(201);
    const { report } = (await preview.json()) as { report: ProblemReport };
    expect(report.bundle).toMatchObject({
        version: "1.0.0",
        commit: "build-sha",
        repository: "user/private",
        includeTranscripts: false,
    });
    expect(external()).toBe(0);
    expect(
        (await request(`/api/reports/${report.id}`, { action: "report" }))
            .status,
    ).toBe(202);
    await reports.settled();
    expect(external()).toBe(1);
    expect(
        await (await request(`/api/reports/${report.id}`)).json(),
    ).toMatchObject({ report: { status: "reported", issueNumber: 5 } });
    expect(await (await request("/api/reports")).json()).toMatchObject({
        reports: [{ id: report.id }],
    });
});
test("unauthenticated requests cannot collect or start reports", async () => {
    const { request, saved, external } = setup();
    expect(
        (await request("/api/reports/preview", { runId: "run-1" }, false))
            .status,
    ).toBe(401);
    expect(saved.size).toBe(0);
    expect(external()).toBe(0);
});
test("invalid runs, path traversal, unsupported harnesses and missing fix assignment are rejected", async () => {
    const { request, external } = setup();
    expect(
        (await request("/api/reports/preview", { runId: "absent" })).status,
    ).toBe(404);
    expect(
        (await request("/api/reports/preview", { runId: "../outside" })).status,
    ).toBe(400);
    await request("/api/reports/preview", { runId: "run-1" });
    expect(
        (await request("/api/reports/report-1", { action: "fix" })).status,
    ).toBe(400);
    expect(
        (
            await request("/api/reports/report-1", {
                action: "fix",
                harness: "shell",
            })
        ).status,
    ).toBe(400);
    expect(external()).toBe(0);
});