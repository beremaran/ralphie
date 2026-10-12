import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
    makeRunLayout,
    runHistoryDirectory,
} from "../../src/run/adapters/layout.ts";
import { pruneRunHistory } from "../../src/run/adapters/run-history.ts";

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

describe("run history pruning", () => {
    const withRuns = async (
        count: number,
        check: (directory: string) => Promise<void>,
    ): Promise<void> => {
        const directory = await mkdtemp(join(tmpdir(), "ralphie-history-"));
        try {
            for (let index = 0; index < count; index += 1) {
                const run = join(directory, `run-${index}`);
                await mkdir(run);
                // run-0 is the oldest.
                const time = new Date(Date.UTC(2026, 0, 1, 0, index));
                await utimes(run, time, time);
            }
            await check(directory);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    };

    test("keeps the newest runs so that, with the current one, the limit holds", async () => {
        await withRuns(25, async (directory) => {
            await pruneRunHistory({
                directory,
                currentRunId: "current",
                limit: 20,
            });
            const left = (await readdir(directory)).sort(
                (left, right) => Number(left.slice(4)) - Number(right.slice(4)),
            );
            expect(left).toHaveLength(19);
            expect(left[0]).toBe("run-6");
            expect(left.at(-1)).toBe("run-24");
        });
    });

    test("never removes the current run", async () => {
        await withRuns(3, async (directory) => {
            await pruneRunHistory({
                directory,
                currentRunId: "run-0",
                limit: 1,
            });
            expect(await readdir(directory)).toEqual(["run-0"]);
        });
    });

    test("does nothing when there is no history yet", async () => {
        await pruneRunHistory({
            directory: join(tmpdir(), "ralphie-no-such-history"),
            currentRunId: "current",
        });
    });
});