import { describe, expect, test } from "bun:test";
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
    makeRunLayout,
    repositoryRunsDirectory,
    runHistoryDirectory,
} from "../../src/run/adapters/layout.ts";
import { HARNESS_ROLES } from "../../src/harness/ports.ts";
import { RUN_STATE_VERSION } from "../../src/run/state.ts";
import { makeFileRunHistory } from "../../src/run/adapters/run-history.ts";
import { pruneFinishedRuns } from "../../src/run/app/history.ts";

describe("run history location", () => {
    test("uses XDG_STATE_HOME when it is an absolute path", () => {
        expect(
            runHistoryDirectory({ XDG_STATE_HOME: "/state" }, "/home/me"),
        ).toBe("/state/ralphie/runs");
    });

    test.each([{}, { XDG_STATE_HOME: "" }, { XDG_STATE_HOME: "relative" }])(
        "falls back to ~/.local/state otherwise (%o)",
        (environment) => {
            expect(runHistoryDirectory(environment, "/home/me")).toBe(
                "/home/me/.local/state/ralphie/runs",
            );
        },
    );

    test("puts every run artifact outside the workspace", () => {
        const layout = makeRunLayout(
            "/work/ralphie",
            "run-1",
            "/state/ralphie/runs",
        );
        expect(layout.workspaceRoot).toBe("/work/ralphie");
        expect(layout.runWorkspace).toBe("/work/ralphie/run-1");
        expect(layout.clonePath).toBe("/work/ralphie/run-1/clone");
        expect(layout.issueWorktreePath(42)).toBe(
            "/work/ralphie/run-1/issues/42",
        );
        expect(
            makeRunLayout("/work/ralphie", "run-2", "/state").runWorkspace,
        ).not.toBe(layout.runWorkspace);
        expect(layout.runRoot).toBe("/state/ralphie/runs/run-1");
        for (const path of [
            layout.statePath,
            layout.eventLogPath,
            layout.issueArtifactsPath(7),
            layout.diagnosticsPath(7, "hand-off-1"),
        ]) {
            expect(path.startsWith("/state/ralphie/runs/run-1/")).toBe(true);
        }
    });
});

describe("repository run directories", () => {
    test("lowercases owner and repository", () => {
        expect(repositoryRunsDirectory("/runs", "Acme/API.js")).toBe(
            "/runs/acme/api.js",
        );
    });
});

describe("run history", () => {
    const REPO = "Acme/Api";
    const write = async (
        root: string,
        repository: string,
        runId: string,
        status: "active" | "complete",
        minute: number,
    ): Promise<void> => {
        const run = join(repositoryRunsDirectory(root, repository), runId);
        await mkdir(run, { recursive: true });
        await writeFile(
            join(run, "state.json"),
            JSON.stringify({
                version: RUN_STATE_VERSION,
                status,
                runId,
                repository,
                branch: "main",
                roles: Object.fromEntries(
                    HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
                ),
                queue: {
                    pending: [],
                    completedIssueNumbers: [],
                    processedCount: 0,
                },
                outcomes: [],
                updatedAt: new Date(
                    Date.UTC(2026, 0, 1, 0, minute),
                ).toISOString(),
            }),
        );
    };
    const withRoot = async (
        check: (root: string) => Promise<void>,
    ): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "ralphie-history-"));
        try {
            await check(root);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    };

    test("lists one repository's runs newest first", async () => {
        await withRoot(async (root) => {
            await write(root, REPO, "a", "complete", 1);
            await write(root, REPO, "b", "active", 2);
            await write(root, "acme/other", "c", "complete", 3);
            const runs = await makeFileRunHistory(root).list("acme/api");
            expect(runs.map((run) => [run.runId, run.finished])).toEqual([
                ["b", false],
                ["a", true],
            ]);
        });
    });

    test("refuses to delete an unfinished or unknown run", async () => {
        await withRoot(async (root) => {
            await write(root, REPO, "live", "active", 1);
            const history = makeFileRunHistory(root);
            await expect(history.delete(REPO, "live")).rejects.toThrow();
            await expect(history.delete(REPO, "missing")).rejects.toThrow();
            await expect(history.delete(REPO, "../x")).rejects.toThrow();
            expect((await history.list(REPO)).length).toBe(1);
        });
    });

    test("prunes the oldest finished runs only, within one repository", async () => {
        await withRoot(async (root) => {
            await write(root, REPO, "old", "complete", 1);
            await write(root, REPO, "interrupted", "active", 2);
            await write(root, REPO, "mid", "complete", 3);
            await write(root, REPO, "new", "complete", 4);
            await write(root, "acme/other", "x", "complete", 0);
            await write(root, "acme/other", "y", "complete", 1);
            await mkdir(join(root, "flat-run-id"));
            await pruneFinishedRuns({
                history: makeFileRunHistory(root),
                repository: REPO,
                keep: 2,
            });
            expect(
                (await readdir(repositoryRunsDirectory(root, REPO))).sort(),
            ).toEqual(["interrupted", "mid", "new"]);
            expect(
                await readdir(repositoryRunsDirectory(root, "acme/other")),
            ).toHaveLength(2);
            expect(await readdir(root)).toContain("flat-run-id");
        });
    });

    test("does nothing when there is no history yet", async () => {
        await pruneFinishedRuns({
            history: makeFileRunHistory(join(tmpdir(), "ralphie-no-history")),
            repository: REPO,
            keep: 1,
        });
    });
});
describe("interrupted run history (ADR-0009)", () => {
    const REPO = "acme/api";
    const writeRaw = async (
        root: string,
        runId: string,
        state: Record<string, unknown>,
    ): Promise<void> => {
        const run = join(repositoryRunsDirectory(root, REPO), runId);
        await mkdir(run, { recursive: true });
        await writeFile(join(run, "state.json"), JSON.stringify(state));
    };
    const stateFor = (runId: string, overrides: Record<string, unknown>) => ({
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
    const withRoot = async (
        check: (root: string) => Promise<void>,
    ): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "ralphie-interrupted-"));
        try {
            await check(root);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    };

    test("an interrupted run is unfinished, is never pruned, and cannot be deleted", async () => {
        await withRoot(async (root) => {
            await writeRaw(root, "interrupted", stateFor("interrupted", {}));
            await writeRaw(
                root,
                "done",
                stateFor("done", { status: "complete" }),
            );
            const history = makeFileRunHistory(root);
            const runs = await history.list(REPO);
            expect(
                runs.map((run) => [run.runId, run.status, run.finished]),
            ).toEqual(
                expect.arrayContaining([
                    ["interrupted", "interrupted", false],
                    ["done", "complete", true],
                ]),
            );
            expect(runs).toHaveLength(2);
            await pruneFinishedRuns({ history, repository: REPO, keep: 0 });
            expect(
                (await readdir(repositoryRunsDirectory(root, REPO))).sort(),
            ).toEqual(["interrupted"]);
            await expect(history.delete(REPO, "interrupted")).rejects.toThrow(
                "interrupted and cannot be deleted",
            );
        });
    });

    test("reads a saved state as readable, or as unreadable when another version saved it", async () => {
        await withRoot(async (root) => {
            await writeRaw(root, "current", stateFor("current", {}));
            await writeRaw(
                root,
                "old",
                stateFor("old", { version: RUN_STATE_VERSION - 1 }),
            );
            const history = makeFileRunHistory(root);
            expect((await history.read(REPO, "current")).kind).toBe("readable");
            expect(await history.read(REPO, "old")).toMatchObject({
                kind: "unreadable",
                version: RUN_STATE_VERSION - 1,
            });
            expect((await history.read(REPO, "absent")).kind).toBe("missing");
        });
    });

    test("ends an unreadable run with its reason, keeping its version and other fields", async () => {
        await withRoot(async (root) => {
            await writeRaw(
                root,
                "old",
                stateFor("old", { version: RUN_STATE_VERSION - 1 }),
            );
            const history = makeFileRunHistory(root);
            await history.end({
                repository: REPO,
                runId: "old",
                reason: "Ended at startup: saved by another state version.",
                at: "2026-01-02T00:00:00.000Z",
            });
            const saved = JSON.parse(
                await readFile(
                    join(
                        repositoryRunsDirectory(root, REPO),
                        "old",
                        "state.json",
                    ),
                    "utf8",
                ),
            );
            expect(saved).toMatchObject({
                version: RUN_STATE_VERSION - 1,
                status: "complete",
                runOutcome: {
                    kind: "ended",
                    reason: "Ended at startup: saved by another state version.",
                },
                branch: "main",
                updatedAt: "2026-01-02T00:00:00.000Z",
            });
            const [entry] = await history.list(REPO);
            expect(entry?.finished).toBe(true);
        });
    });

    test("ends a readable interrupted run, which then prunes like any finished run", async () => {
        await withRoot(async (root) => {
            await writeRaw(root, "live", stateFor("live", {}));
            const history = makeFileRunHistory(root);
            await history.end({
                repository: REPO,
                runId: "live",
                reason: "Ended from the server.",
                at: "2026-01-02T00:00:00.000Z",
            });
            expect(await history.read(REPO, "live")).toMatchObject({
                kind: "readable",
                state: { status: "complete", runOutcome: { kind: "ended" } },
            });
            await pruneFinishedRuns({ history, repository: REPO, keep: 0 });
            expect(await readdir(repositoryRunsDirectory(root, REPO))).toEqual(
                [],
            );
        });
    });
});