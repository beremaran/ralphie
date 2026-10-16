import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parseCliArgs, runCommand } from "../src/command.ts";
import { repositoryRunsDirectory } from "../src/run/adapters/layout.ts";
import { HARNESS_ROLES } from "../src/harness/ports.ts";
import {
    RUN_STATE_VERSION,
    RunStateStatus,
    type RunState,
} from "../src/run/state.ts";
import type { WorkflowOptions } from "../src/workflow/ports.ts";
import {
    recordingFactories,
    temporaryDirectory,
    writeConfigDirectory,
} from "./shared/config-fixture.ts";

const REPO = "owner/repository";

const savedState = (runId: string): RunState => ({
    version: RUN_STATE_VERSION,
    status: RunStateStatus.Interrupted,
    runId,
    repository: REPO,
    branch: "main",
    roles: Object.fromEntries(
        HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
    ) as RunState["roles"],
    queue: { pending: [], completedIssueNumbers: [], processedCount: 0 },
    outcomes: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
});

/** A state directory holding one saved run for the repository, when given. */
const stateWith = async (run?: RunState): Promise<string> => {
    const state = await temporaryDirectory();
    if (run !== undefined) {
        const directory = join(
            repositoryRunsDirectory(join(state, "ralphie", "runs"), REPO),
            run.runId,
        );
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "state.json"), JSON.stringify(run));
    }
    return state;
};

const drain = async (
    args: ReadonlyArray<string>,
    state: string,
    config: string,
    record: (options: WorkflowOptions) => void,
) =>
    runCommand(["drain", REPO, "--config", config, ...args], {
        environment: { XDG_STATE_HOME: state },
        homeDirectory: "/nonexistent/ralphie-test-home",
        output: { stdout: () => {}, stderr: () => {} },
        factories: recordingFactories(record),
    }).finally(() => {
        process.exitCode = 0;
    });

describe("drain --resume (ADR-0009)", () => {
    test("parses --resume for drain only", () => {
        expect(parseCliArgs(["drain", REPO, "--resume"]).options.resume).toBe(
            true,
        );
        expect(parseCliArgs(["drain", REPO]).options.resume).toBe(false);
        expect(() => parseCliArgs(["run", "--resume"])).toThrow(
            "--resume is only available on ralphie drain.",
        );
    });

    test("an interrupted run blocks a plain drain, which fails and names --resume", async () => {
        const config = await writeConfigDirectory("{}");
        const state = await stateWith(savedState("run-saved"));
        const seen: WorkflowOptions[] = [];
        const error = await drain([], state, config, (options) =>
            seen.push(options),
        ).then(
            () => {
                throw new Error("expected drain to reject");
            },
            (caught: unknown) => caught as Error,
        );
        expect(error.message).toContain("run-saved");
        expect(error.message).toContain(`drain ${REPO} --resume`);
        expect(seen).toEqual([]);
    });

    test("drain --resume continues the interrupted run under its own id", async () => {
        const config = await writeConfigDirectory("{}");
        const run = savedState("run-saved");
        const state = await stateWith(run);
        const seen: WorkflowOptions[] = [];
        await drain(["--resume"], state, config, (options) =>
            seen.push(options),
        );
        expect(seen).toHaveLength(1);
        expect(seen[0]?.runId).toBe("run-saved");
        expect(seen[0]?.resume).toMatchObject({
            runId: "run-saved",
            status: RunStateStatus.Interrupted,
        });
    });

    test("drain --resume with nothing to resume fails", async () => {
        const config = await writeConfigDirectory("{}");
        const state = await stateWith();
        const error = await drain(["--resume"], state, config, () => {}).then(
            () => {
                throw new Error("expected drain to reject");
            },
            (caught: unknown) => caught as Error,
        );
        expect(error.message).toBe(`No interrupted run to resume for ${REPO}.`);
    });

    test("a drain with no interrupted run starts a fresh one", async () => {
        const config = await writeConfigDirectory("{}");
        const state = await stateWith();
        const seen: WorkflowOptions[] = [];
        await drain([], state, config, (options) => seen.push(options));
        expect(seen[0]?.resume).toBeUndefined();
    });
});