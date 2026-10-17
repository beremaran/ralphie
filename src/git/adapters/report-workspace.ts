import type { GitWorkingTreeService } from "../ports.ts";
import { mkdir } from "node:fs/promises";
import { dirname, delimiter, join } from "node:path";
import type { CommandRunnerService } from "../../process/ports.ts";
import type { ReportWorkspace } from "../../reports/ports.ts";

const SOURCE = "https://github.com/beremaran/ralphie.git";
export const makeReportWorkspace = (
    root: string,
    runner: CommandRunnerService,
    workingTree: GitWorkingTreeService,
): ReportWorkspace => {
    const bases = new Map<string, string>();
    const run = async (
        directory: string,
        command: string,
        args: readonly string[],
        signal?: AbortSignal,
        trimStdout = true,
    ) => {
        const result = await runner.run(command, args, {
            cwd: directory,
            trimStdout,
            ...(command === process.execPath
                ? {
                      env: {
                          PATH: [dirname(process.execPath), process.env.PATH]
                              .filter(Boolean)
                              .join(delimiter),
                      },
                  }
                : {}),
            ...(signal === undefined ? {} : { signal }),
            timeoutMs: 20 * 60 * 1000,
            processGroup: true,
        });
        if (result.exitCode !== 0)
            throw new Error(
                `${command} failed: ${result.stderr.slice(-6000)}\n${result.stdout.slice(-6000)}`,
            );
        return trimStdout ? result.stdout.trim() : result.stdout;
    };
    const assertUncommitted = async (
        directory: string,
        signal: AbortSignal,
    ): Promise<void> => {
        const base = bases.get(directory);
        if (
            base === undefined ||
            (await run(directory, "git", ["rev-parse", "HEAD"], signal)) !==
                base
        )
            throw new Error(
                "Repair session changed HEAD; unreviewed commits will not be published.",
            );
    };
    return {
        assertUncommitted,
        reviewDiff: async (directory, signal) => {
            await assertUncommitted(directory, signal);
            await run(directory, "git", ["add", "--all"], signal);
            const patch = await run(
                directory,
                "git",
                [
                    "diff",
                    "--cached",
                    "--binary",
                    "--no-ext-diff",
                    "--no-textconv",
                    "HEAD",
                ],
                signal,
                false,
            );
            if (patch === "") throw new Error("Repair produced no changes.");
            return patch;
        },
        prepare: async (id, base, signal) => {
            if (!/^[a-zA-Z0-9_-]+$/.test(id))
                throw new Error("Invalid report id.");
            await mkdir(root, { recursive: true });
            const directory = join(root, id);
            const branch = `ralphie/report-${id}`;
            await run(
                root,
                "git",
                [
                    "clone",
                    "--branch",
                    base,
                    "--single-branch",
                    "--",
                    SOURCE,
                    directory,
                ],
                signal,
            );
            bases.set(
                directory,
                await run(directory, "git", ["rev-parse", "HEAD"], signal),
            );
            await run(directory, "git", ["switch", "-c", branch], signal);
            await run(
                directory,
                "git",
                ["config", "user.name", "Ralphie"],
                signal,
            );
            await run(
                directory,
                "git",
                ["config", "user.email", "ralphie@ralphie.invalid"],
                signal,
            );
            return { directory, branch };
        },
        verify: async (directory, signal) => {
            const before = await workingTree.fingerprint(directory, signal);
            await run(
                directory,
                process.execPath,
                ["install", "--frozen-lockfile"],
                signal,
            );
            await run(directory, process.execPath, ["run", "check"], signal);
            if ((await workingTree.fingerprint(directory, signal)) !== before)
                throw new Error(
                    "Verification changed the reviewed source. Repair was not published.",
                );
        },
        publish: async ({ directory, branch, pushUrl, signal }) => {
            const base = bases.get(directory);
            if (base === undefined)
                throw new Error("Repair workspace base is unknown.");
            if (
                (await run(
                    directory,
                    "git",
                    ["remote", "get-url", "origin"],
                    signal,
                )) !== SOURCE
            )
                throw new Error("Repair session changed the upstream remote.");
            if (
                (await run(
                    directory,
                    "git",
                    ["branch", "--show-current"],
                    signal,
                )) !== branch
            )
                throw new Error("Repair session changed branches.");
            await assertUncommitted(directory, signal);
            await run(directory, "git", ["add", "--all"], signal);
            await run(
                directory,
                "git",
                ["diff", "--cached", "--check"],
                signal,
            );
            if (
                !(await run(
                    directory,
                    "git",
                    ["diff", "--cached", "--name-only"],
                    signal,
                ))
            )
                throw new Error("Repair produced no changes.");
            await run(
                directory,
                "git",
                [
                    "commit",
                    "-m",
                    `Fix diagnostic report ${branch.slice("ralphie/report-".length)}`,
                ],
                signal,
            );
            await run(
                directory,
                "git",
                [
                    "-c",
                    "credential.helper=",
                    "-c",
                    "credential.helper=!gh auth git-credential",
                    "push",
                    "--",
                    pushUrl,
                    `HEAD:refs/heads/${branch}`,
                ],
                signal,
            );
        },
    };
};