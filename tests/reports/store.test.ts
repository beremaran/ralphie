import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReportStore } from "../../src/reports/adapters/store.ts";
import type { ProblemReport } from "../../src/reports/ports.ts";

test("reports persist across store instances, independently of run history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ralphie-reports-"));
    try {
        const store = makeReportStore(directory);
        expect(await store.list()).toEqual([]);
        const report: ProblemReport = {
            id: "one",
            status: "failed",
            stage: "check",
            createdAt: "2026-10-16",
            updatedAt: "2026-10-16",
            description: "bad",
            issueUrl: "https://github.com/beremaran/ralphie/issues/2",
            bundle: {
                version: "1",
                commit: "sha",
                repository: "a/b",
                runId: "r",
                includeTranscripts: false,
                events: [],
                summary: {},
                truncated: false,
            },
        };
        await store.save(report);
        expect(await makeReportStore(directory).read("one")).toEqual(report);
        expect(await makeReportStore(directory).list()).toEqual([report]);
        await expect(store.read("../outside")).rejects.toThrow(
            "Invalid report id",
        );
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});