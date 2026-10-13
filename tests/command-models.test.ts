import { describe, expect, test } from "bun:test";
import { parseCliArgs, runCommand } from "../src/command.ts";

const runModels = async (args: ReadonlyArray<string>, available = true) => {
    const stdout: string[] = [];
    const run = runCommand(args, {
        environment: {},
        homeDirectory: "/nonexistent/ralphie-models-test-home",
        output: { stdout: (text) => stdout.push(text), stderr: () => {} },
        factories: {
            harnessProbe: {
                installed: async (name) =>
                    available && name === "claude"
                        ? { ok: true }
                        : { ok: false, message: "not installed" },
            },
            modelCatalog: { list: async () => [{ id: "opus", name: "Opus" }] },
            makeRuntime: () => {
                throw new Error("must not create a workflow");
            },
            makeCoordinator: () => {
                throw new Error("must not create a coordinator");
            },
            githubLogin: () => {
                throw new Error("must not contact GitHub");
            },
        },
    });
    return { stdout, error: await run.catch((error: unknown) => error) };
};

describe("models command", () => {
    test("prints models and unavailable harnesses without a repository or config", async () => {
        const { stdout, error } = await runModels(["models"]);
        expect(error).toBeUndefined();
        expect(stdout.join("")).toContain("claude:\n  opus  Opus");
        expect(stdout.join("")).toContain("codex: unavailable (not installed)");
        expect(parseCliArgs(["models"]).options.repo).toBeUndefined();
        expect(parseCliArgs(["drain", "owner/models"]).options.repo).toBe(
            "owner/models",
        );
    });

    test("prints one JSON document with per-harness statuses", async () => {
        const { stdout, error } = await runModels([
            "models",
            "--output",
            "json",
        ]);
        expect(error).toBeUndefined();
        const report = JSON.parse(stdout.join(""));
        expect(report.harnesses).toHaveLength(4);
        expect(report.harnesses[0]).toEqual({
            harness: "claude",
            status: "available",
            models: [{ id: "opus", name: "Opus" }],
        });
    });

    test("prints diagnostics and fails when every harness is unavailable", async () => {
        const { stdout, error } = await runModels(
            ["models", "--output", "json"],
            false,
        );
        expect(
            JSON.parse(stdout.join("")).harnesses.every(
                (h: { status: string }) => h.status === "unavailable",
            ),
        ).toBe(true);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(
            "No harness could list models",
        );
    });

    test("rejects repository and configuration arguments on models", () => {
        for (const args of [
            ["models", "owner/repo"],
            ["models", "--config", "config.yaml"],
            ["models", "--set", "roles.default=pi"],
        ]) {
            expect(() => parseCliArgs(args)).toThrow();
        }
    });
});