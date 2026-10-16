import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runCommand, type CommandFactories } from "../src/command.ts";
import type { HarnessStartupChecker } from "../src/harness/app/startup-checks.ts";
import type {
    IssueSettingsReading,
    SchedulingLimits,
} from "../src/workflow/ports.ts";
import type { IssueWorkflowRuntime } from "../src/runtime.ts";
import { DEFAULT_IMPLEMENTATION_ATTEMPTS } from "../src/issues/domain/stage.ts";
import {
    recordingFactories,
    writeConfigDirectory,
} from "./shared/config-fixture.ts";

type Reading = IssueSettingsReading & { readonly valid: true };

/**
 * Drains once with the given checker and returns the runtime the workflow
 * received, so the test can call the per-issue readers itself.
 */
const captureRuntime = async (
    args: ReadonlyArray<string>,
    checkHarnesses: HarnessStartupChecker = async () => ({
        errors: [],
        warnings: [],
    }),
) => {
    const base = recordingFactories(() => {});
    let captured: IssueWorkflowRuntime | undefined;
    const factories: CommandFactories = {
        ...base,
        checkHarnesses,
        runWorkflow: (options, runtime) => {
            captured = runtime;
            return base.runWorkflow!(options, runtime);
        },
    };
    await runCommand(args, {
        environment: {},
        homeDirectory: "/nonexistent/ralphie-test-home",
        output: { stdout: () => {}, stderr: () => {} },
        factories,
    });
    if (captured === undefined) throw new Error("The workflow never ran.");
    return captured;
};

const readerOf = (runtime: IssueWorkflowRuntime) => {
    const reader = runtime.issueSettings;
    if (reader === undefined) throw new Error("No issue settings reader.");
    return reader;
};

describe("command issue settings (ADR-0010)", () => {
    test("each issue start re-reads the config file and applies --set again", async () => {
        const config = await writeConfigDirectory("{}");
        const runtime = await captureRuntime([
            "drain",
            "owner/repository",
            "--config",
            config,
            "--set",
            "limits.reviewRounds=3",
        ]);
        const read = readerOf(runtime);
        const first = (await read()) as Reading;
        expect(first.settings.reviewRounds).toBe(3);
        expect(first.settings.implementationAttempts).toBe(
            DEFAULT_IMPLEMENTATION_ATTEMPTS,
        );

        await writeFile(
            join(config, "config.yaml"),
            "limits:\n  implementationAttempts: 4\n",
        );
        const second = (await read()) as Reading;
        expect(second.settings.implementationAttempts).toBe(4);
        expect(second.settings.reviewRounds).toBe(3);
    });

    test("invalid settings give an invalid reading until a change makes them valid", async () => {
        const config = await writeConfigDirectory("{}");
        const runtime = await captureRuntime([
            "drain",
            "owner/repository",
            "--config",
            config,
        ]);
        const read = readerOf(runtime);
        await writeFile(join(config, "config.yaml"), "approval: nope\n");
        const invalid = await read();
        expect(invalid.valid).toBe(false);
        expect(invalid.valid ? "" : invalid.message).toContain("approval");

        await writeFile(join(config, "config.yaml"), "approval: yolo\n");
        const valid = (await read()) as Reading;
        expect(valid.settings.roles.implementer.approval).toBe("yolo");
    });

    test("a re-read checks only the roles it newly assigns", async () => {
        const config = await writeConfigDirectory("{}");
        const seen: Array<ReadonlyArray<string>> = [];
        const runtime = await captureRuntime(
            ["drain", "owner/repository", "--config", config],
            async (input) => {
                seen.push(Object.keys(input.roles));
                return { errors: [], warnings: [] };
            },
        );
        const read = readerOf(runtime);
        expect(seen).toHaveLength(1);

        await read();
        expect(seen).toHaveLength(1);

        await writeFile(
            join(config, "config.yaml"),
            "roles:\n  reviewer: codex\n",
        );
        await read();
        expect(seen).toHaveLength(2);
        expect(seen[1]?.slice().sort()).toEqual([
            "spec-reviewer",
            "standards-reviewer",
        ]);

        await read();
        expect(seen).toHaveLength(2);
    });

    test("a failed startup check is cached: the reading stays invalid without a new check", async () => {
        const config = await writeConfigDirectory("{}");
        let checks = 0;
        const runtime = await captureRuntime(
            ["drain", "owner/repository", "--config", config],
            async (input) => {
                checks += 1;
                const codex = Object.values(input.roles).some(
                    (role) => role?.harness === "codex",
                );
                return {
                    errors: codex
                        ? ["Harness codex is not usable (missing)."]
                        : [],
                    warnings: [],
                };
            },
        );
        const read = readerOf(runtime);
        expect((await read()).valid).toBe(true);

        await writeFile(
            join(config, "config.yaml"),
            "roles:\n  reviewer: codex\n",
        );
        const failed = await read();
        expect(failed.valid).toBe(false);
        expect(failed.valid ? "" : failed.message).toContain(
            "Harness codex is not usable",
        );
        const checksAfterFailure = checks;
        const again = await read();
        expect(again.valid).toBe(false);
        expect(checks).toBe(checksAfterFailure);
    });

    test("live limits keep the last valid values while the settings are invalid", async () => {
        const config = await writeConfigDirectory("maxIssuesInFlight: 2\n");
        const runtime = await captureRuntime([
            "drain",
            "owner/repository",
            "--config",
            config,
        ]);
        const limits = runtime.schedulingLimits;
        if (limits === undefined) throw new Error("No live limits.");
        const read = (): Promise<SchedulingLimits> => limits();
        expect((await read()).maxIssuesInFlight).toBe(2);

        await writeFile(join(config, "config.yaml"), "approval: nope\n");
        expect((await read()).maxIssuesInFlight).toBe(2);

        await writeFile(join(config, "config.yaml"), "maxIssuesInFlight: 3\n");
        expect((await read()).maxIssuesInFlight).toBe(3);
    });
});