import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { HARNESS_ROLES } from "../../src/harness/ports.ts";
import { repositoryRunsDirectory } from "../../src/run/adapters/layout.ts";
import { makeFileRunHistory } from "../../src/run/adapters/run-history.ts";
import { settleUnfinishedRuns } from "../../src/run/app/startup.ts";
import { RUN_STATE_VERSION } from "../../src/run/state.ts";

const REPO = "acme/api";
const AT = "2026-01-02T00:00:00.000Z";

const stateFor = (
    runId: string,
    overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
    version: RUN_STATE_VERSION,
    status: "interrupted",
    runId,
    repository: REPO,
    branch: "main",
    roles: Object.fromEntries(
        HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
    ),
    queue: { pending: [], completedIssueNumbers: [], processedCount: 0 },
    outcomes: [],
    updatedAt: "2026-01-01T00:01:00.000Z",
    ...overrides,
});

const writeRun = async (
    root: string,
    runId: string,
    content: Record<string, unknown> | string,
): Promise<void> => {
    const run = join(repositoryRunsDirectory(root, REPO), runId);
    await mkdir(run, { recursive: true });
    await writeFile(
        join(run, "state.json"),
        typeof content === "string" ? content : JSON.stringify(content),
    );
};

const readRun = async (root: string, runId: string) =>
    JSON.parse(
        await readFile(
            join(repositoryRunsDirectory(root, REPO), runId, "state.json"),
            "utf8",
        ),
    );

const settle = async (root: string) => {
    const notices: string[] = [];
    const found = await settleUnfinishedRuns({
        history: makeFileRunHistory(root),
        repository: REPO,
        at: AT,
        notify: (message) => notices.push(message),
    });
    return { found, notices };
};

const withRoot = async (check: (root: string) => Promise<void>) => {
    const root = await mkdtemp(join(tmpdir(), "ralphie-startup-"));
    try {
        await check(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
};

describe("startup settlement of unfinished runs (ADR-0009)", () => {
    test("an interrupted run is found for resuming, and an unfinished run is no longer active", async () => {
        await withRoot(async (root) => {
            await writeRun(root, "interrupted", stateFor("interrupted"));
            const { found, notices } = await settle(root);
            expect(notices).toEqual([]);
            expect(found).toMatchObject({
                kind: "found",
                state: { runId: "interrupted", status: "interrupted" },
            });
        });
    });

    test("an active run left by a dead process counts as interrupted", async () => {
        await withRoot(async (root) => {
            await writeRun(
                root,
                "crashed",
                stateFor("crashed", { status: "active" }),
            );
            const { found } = await settle(root);
            expect(found).toMatchObject({
                kind: "found",
                state: { runId: "crashed", status: "interrupted" },
            });
        });
    });

    test("a finished repository has nothing to resume and its runs are left alone", async () => {
        await withRoot(async (root) => {
            await writeRun(
                root,
                "done",
                stateFor("done", {
                    status: "complete",
                    runOutcome: { kind: "drained" },
                }),
            );
            const { found, notices } = await settle(root);
            expect(found).toEqual({ kind: "none" });
            expect(notices).toEqual([]);
            expect(await readRun(root, "done")).toMatchObject({
                status: "complete",
                runOutcome: { kind: "drained" },
            });
        });
    });

    test("a run saved by another state version is ended with a notice, never migrated", async () => {
        await withRoot(async (root) => {
            await writeRun(
                root,
                "old",
                stateFor("old", { version: RUN_STATE_VERSION - 1 }),
            );
            const { found, notices } = await settle(root);
            expect(found).toEqual({ kind: "none" });
            expect(notices).toEqual([
                `Run old ended: saved by Ralphie state version ${RUN_STATE_VERSION - 1}, not ${RUN_STATE_VERSION}.`,
            ]);
            expect(await readRun(root, "old")).toMatchObject({
                version: RUN_STATE_VERSION - 1,
                status: "complete",
                runOutcome: {
                    kind: "ended",
                    reason: `Ended at startup: saved by Ralphie state version ${RUN_STATE_VERSION - 1}, not ${RUN_STATE_VERSION}.`,
                },
            });
        });
    });

    test("a run whose saved state cannot be read is ended with a notice", async () => {
        await withRoot(async (root) => {
            await writeRun(root, "torn", "{ not json");
            const { found, notices } = await settle(root);
            expect(found).toEqual({ kind: "none" });
            expect(notices).toEqual([
                "Run torn ended: its saved state could not be read.",
            ]);
        });
    });

    test("with several unfinished runs the newest is kept and the rest are ended as superseded", async () => {
        await withRoot(async (root) => {
            await writeRun(
                root,
                "older",
                stateFor("older", { updatedAt: "2026-01-01T00:00:00.000Z" }),
            );
            await writeRun(
                root,
                "newer",
                stateFor("newer", { updatedAt: "2026-01-01T00:05:00.000Z" }),
            );
            const { found, notices } = await settle(root);
            expect(found).toMatchObject({
                kind: "found",
                state: { runId: "newer" },
            });
            expect(notices).toEqual(["Run older ended: superseded."]);
            expect(await readRun(root, "older")).toMatchObject({
                status: "complete",
                runOutcome: { kind: "ended" },
            });
            expect(await readRun(root, "newer")).toMatchObject({
                status: "interrupted",
            });
        });
    });
});