import { describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runCommand, type CommandFactories } from "../src/command.ts";
import { yamlConfigDocumentReader } from "../src/config/adapters/yaml-file.ts";
import { loadSettings } from "../src/config/load.ts";
import { parseRepositoryArgument } from "../src/github/repository.ts";
import { resolveRoleAssignments } from "../src/harness/app/roles.ts";
import { makeHarnessStartupChecker } from "../src/harness/app/startup-checks.ts";
import {
    HARNESS_NAMES,
    type HarnessProbe,
    UNVERIFIED_HARNESSES,
} from "../src/harness/ports.ts";
import {
    temporaryDirectory,
    workflowErrorFor,
} from "./shared/config-fixture.ts";

const probeWith = (
    installed: ReadonlyArray<string>,
): Pick<HarnessProbe, "installed"> & HarnessProbe => ({
    capabilities: () => ({ nativeSchema: true, budgetCap: true }),
    installed: async (name) =>
        installed.includes(name)
            ? { ok: true }
            : { ok: false, message: "not found" },
    safeAccess: async () => ({ ok: true }),
});

const runInit = async (
    installed: ReadonlyArray<string>,
    home: string,
    extraArgs: ReadonlyArray<string> = [],
): Promise<string> => {
    let stdout = "";
    await runCommand(["init", ...extraArgs], {
        environment: {},
        homeDirectory: home,
        output: {
            stdout: (text) => {
                stdout += text;
            },
            stderr: () => {},
        },
        factories: { harnessProbe: probeWith(installed) },
    });
    return stdout;
};

const configDirectoryFor = (home: string): string =>
    join(home, ".config", "ralphie");

const configPathFor = (home: string): string =>
    join(configDirectoryFor(home), "config.yaml");

describe("ralphie init", () => {
    test("writes a commented config at the default location", async () => {
        const home = await temporaryDirectory();

        const stdout = await runInit(["claude", "codex"], home);

        const text = await readFile(configPathFor(home), "utf8");
        expect(text).toContain("# ");
        expect(text).toContain("default: claude");
        expect(stdout).toContain(configPathFor(home));
        expect(stdout).toContain("claude, codex");
    });

    test("creates an empty repos directory and says how to track one", async () => {
        const home = await temporaryDirectory();

        const stdout = await runInit(["claude"], home);

        const repos = join(configDirectoryFor(home), "repos");
        expect(await readdir(repos)).toEqual([]);
        expect(stdout).toContain(repos);
        expect(stdout).toContain(join("<owner>", "<repo>.yaml"));
    });

    test("writes only global and overridable keys, comments at column 0", async () => {
        const home = await temporaryDirectory();
        await runInit(["codex"], home);

        const text = await readFile(configPathFor(home), "utf8");

        for (const line of text.split("\n")) {
            expect(line).not.toMatch(/^\s+#/);
        }
        for (const key of ["branch", "verify", "merge", "concurrency"]) {
            expect(text).not.toMatch(new RegExp(`^#? ?${key}:`, "m"));
        }
        expect(Bun.YAML.parse(text)).toMatchObject({
            roles: { default: "codex" },
        });
    });

    test("honors --config", async () => {
        const home = await temporaryDirectory();
        const directory = join(home, "custom");

        await runInit(["codex"], home, ["--config", directory]);

        expect(
            await readFile(join(directory, "config.yaml"), "utf8"),
        ).toContain("default: codex");
        expect(await readdir(join(directory, "repos"))).toEqual([]);
    });

    test("never overwrites an existing config", async () => {
        const home = await temporaryDirectory();
        const path = configPathFor(home);
        await runInit(["claude"], home);
        await writeFile(path, "approval: yolo\n");

        await expect(runInit(["claude"], home)).rejects.toThrow(
            "already exists",
        );
        expect(await readFile(path, "utf8")).toBe("approval: yolo\n");
    });

    test("fails when no harness is on PATH", async () => {
        const home = await temporaryDirectory();

        await expect(runInit([], home)).rejects.toThrow(
            "No supported harness found",
        );
    });

    for (const harness of HARNESS_NAMES) {
        test(`defaults for ${harness} pass the startup checks`, async () => {
            const home = await temporaryDirectory();
            await runInit([harness], home);
            await mkdir(join(configDirectoryFor(home), "repos", "o"), {
                recursive: true,
            });
            await writeFile(
                join(configDirectoryFor(home), "repos", "o", "r.yaml"),
                "",
            );

            const loaded = await loadSettings({
                reader: yamlConfigDocumentReader,
                environment: {},
                homeDirectory: home,
                currentDirectory: home,
                overrides: [],
                repository: parseRepositoryArgument("o/r"),
                githubLogin: async () => "o",
            });
            const report = await makeHarnessStartupChecker(
                probeWith([harness]),
            )({ roles: resolveRoleAssignments(loaded.settings) });

            if (UNVERIFIED_HARNESSES.includes(harness)) {
                // The starter leaves the opt-in commented; startup names it.
                expect(report.errors).toHaveLength(1);
                expect(report.errors[0]).toContain(
                    `harnesses.${harness}.experimental: true`,
                );
                expect(await readFile(configPathFor(home), "utf8")).toContain(
                    "# experimental: true",
                );
            } else {
                expect(report.errors).toEqual([]);
            }
        });
    }

    test("a run without a config points at init", async () => {
        const home = await temporaryDirectory();
        const factories: CommandFactories = {};

        const error = await workflowErrorFor(["drain", "owner/repository"], {
            homeDirectory: home,
            factories,
        });

        expect(error.message).toContain("ralphie init");
    });
});