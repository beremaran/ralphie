import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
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