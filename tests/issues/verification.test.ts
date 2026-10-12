import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
    type CommandResult,
    type CommandRunnerService,
} from "../../src/process/ports.ts";
import {
    makeIssueVerificationService,
    PRE_COMMIT_HOOK_COMMAND,
    VerificationCommandError,
} from "../../src/issues/app/verification.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import { commitCleanGitBase } from "../shared/git-fixture.ts";

const TREE_SHA = "a".repeat(40);

type RecordedCall = {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string | undefined;
};

const isHookCheck = ({ command, args }: RecordedCall): boolean =>
    command === "/bin/sh" && (args[1] ?? "").includes("hooks/pre-commit");

const isHookRun = ({ command, args }: RecordedCall): boolean =>
    command === "git" && args[0] === "hook";

/** Answers like a checkout with no pre-commit hook unless `hook` is given. */
const runnerFor = (
    calls: RecordedCall[],
    respond: (call: RecordedCall) => CommandResult,
    hook?: CommandResult,
): CommandRunnerService => ({
    run: async (command, args, options) => {
        const call = { command, args, cwd: options?.cwd };
        if (isHookCheck(call)) {
            return {
                exitCode: hook === undefined ? 1 : 0,
                stdout: "",
                stderr: "",
            };
        }
        calls.push(call);
        if (isHookRun(call) && hook !== undefined) return hook;
        return respond(call);
    },
});

const treeResult = (sha: string): CommandResult => ({
    exitCode: 0,
    stdout: sha,
    stderr: "",
});

describe("issue verification gate", () => {
    test("skips the gate with no commands, even when package.json has a check script", async () => {
        const directory = await mkdtemp(join(tmpdir(), "ralphie-verify-"));
        try {
            await writeFile(
                join(directory, "package.json"),
                JSON.stringify({ scripts: { check: "bun run check" } }),
            );
            const calls: RecordedCall[] = [];
            const verification = makeIssueVerificationService(
                runnerFor(calls, () => treeResult(TREE_SHA)),
            );

            const evidence = await verification.verify(directory, []);

            expect(evidence).toEqual({
                stagedTreeSha: TREE_SHA,
                commands: [],
            });
            expect(calls.map(({ command }) => command)).toEqual(["git", "git"]);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    test("runs configured commands through /bin/sh in the checkout", async () => {
        const calls: RecordedCall[] = [];
        const verification = makeIssueVerificationService(
            runnerFor(calls, (call) =>
                call.command === "git"
                    ? treeResult(TREE_SHA)
                    : { exitCode: 0, stdout: "ok", stderr: "" },
            ),
        );

        const evidence = await verification.verify("/tmp/checkout", [
            "bun run check",
            "git diff --check",
        ]);

        expect(evidence).toEqual({
            stagedTreeSha: TREE_SHA,
            commands: [
                {
                    command: "bun run check",
                    exitCode: 0,
                    stdout: "ok",
                    stderr: "",
                },
                {
                    command: "git diff --check",
                    exitCode: 0,
                    stdout: "ok",
                    stderr: "",
                },
            ],
        });
        expect(calls.filter(({ command }) => command === "/bin/sh")).toEqual([
            {
                command: "/bin/sh",
                args: ["-c", "bun run check"],
                cwd: "/tmp/checkout",
            },
            {
                command: "/bin/sh",
                args: ["-c", "git diff --check"],
                cwd: "/tmp/checkout",
            },
        ]);
    });

    test("rejects a non-zero configured command with its evidence", async () => {
        const verification = makeIssueVerificationService(
            runnerFor([], (call) =>
                call.command === "git"
                    ? treeResult(TREE_SHA)
                    : { exitCode: 1, stdout: "failed", stderr: "boom" },
            ),
        );

        const failure = await verification
            .verify("/tmp/checkout", ["make test"])
            .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(VerificationCommandError);
        expect((failure as VerificationCommandError).verification).toEqual({
            stagedTreeSha: TREE_SHA,
            commands: [
                {
                    command: "make test",
                    exitCode: 1,
                    stdout: "failed",
                    stderr: "boom",
                },
            ],
        });
    });

    test("rejects when a configured command mutates the staged tree", async () => {
        let treeReads = 0;
        const verification = makeIssueVerificationService(
            runnerFor([], (call) => {
                if (call.command !== "git") {
                    return { exitCode: 0, stdout: "", stderr: "" };
                }
                treeReads += 1;
                return treeResult(treeReads === 1 ? TREE_SHA : "b".repeat(40));
            }),
        );

        await expect(
            verification.verify("/tmp/checkout", ["make test"]),
        ).rejects.toThrow("Verification changed the staged tree");
    });

    test("runs the pre-commit hook first and fails it into repairable evidence", async () => {
        const calls: RecordedCall[] = [];
        const verification = makeIssueVerificationService(
            runnerFor(calls, () => treeResult(TREE_SHA), {
                exitCode: 2,
                stdout: "",
                stderr: "error TS6133",
            }),
        );

        const failure = await verification
            .verify("/tmp/checkout", ["make test"])
            .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(VerificationCommandError);
        expect((failure as VerificationCommandError).verification).toEqual({
            stagedTreeSha: TREE_SHA,
            commands: [
                {
                    command: PRE_COMMIT_HOOK_COMMAND,
                    exitCode: 2,
                    stdout: "",
                    stderr: "error TS6133",
                },
            ],
        });
        expect(calls.some(({ command }) => command === "/bin/sh")).toBe(false);
    });
});

describe("pre-commit hook against a real repository", () => {
    const git = async (path: string, ...args: string[]): Promise<string> =>
        (await CommandRunnerLive.run("git", ["-C", path, ...args])).stdout;

    /** A repository with a staged change and a husky-style `core.hooksPath`. */
    const repositoryWithHook = async (
        script: string,
        mode = 0o755,
    ): Promise<string> => {
        const path = await mkdtemp(join(tmpdir(), "ralphie-hook-"));
        await git(path, "init", "-q");
        await commitCleanGitBase(path);
        await mkdir(join(path, "hooks"));
        await writeFile(join(path, "hooks", "pre-commit"), script);
        await chmod(join(path, "hooks", "pre-commit"), mode);
        await git(path, "config", "core.hooksPath", "hooks");
        await writeFile(join(path, "a.txt"), "unformatted\n");
        await git(path, "add", "a.txt");
        return path;
    };

    test("a failing hook is repairable evidence with its output", async () => {
        const path = await repositoryWithHook(
            "#!/bin/sh\necho 'lint failed' >&2\nexit 3\n",
        );
        try {
            const failure = await makeIssueVerificationService(
                CommandRunnerLive,
            )
                .verify(path, ["true"])
                .catch((error: unknown) => error);

            expect(failure).toBeInstanceOf(VerificationCommandError);
            const evidence = (failure as VerificationCommandError).verification;
            expect(evidence.commands).toEqual([
                {
                    command: PRE_COMMIT_HOOK_COMMAND,
                    exitCode: 3,
                    stdout: "",
                    stderr: "lint failed",
                },
            ]);
        } finally {
            await rm(path, { recursive: true, force: true });
        }
    });

    test("the gate verifies the tree a formatting hook restaged", async () => {
        const path = await repositoryWithHook(
            "#!/bin/sh\necho formatted > a.txt\ngit add a.txt\n",
        );
        try {
            const evidence = await makeIssueVerificationService(
                CommandRunnerLive,
            ).verify(path, ["grep -q formatted a.txt"]);

            expect(evidence.stagedTreeSha).toBe(
                (await git(path, "write-tree")).trim(),
            );
            expect(evidence.commands.map(({ command }) => command)).toEqual([
                PRE_COMMIT_HOOK_COMMAND,
                "grep -q formatted a.txt",
            ]);
        } finally {
            await rm(path, { recursive: true, force: true });
        }
    });

    test("a non-executable hook is skipped, as Git skips it", async () => {
        const path = await repositoryWithHook("#!/bin/sh\nexit 1\n", 0o644);
        try {
            const evidence = await makeIssueVerificationService(
                CommandRunnerLive,
            ).verify(path, []);

            expect(evidence.commands).toEqual([]);
        } finally {
            await rm(path, { recursive: true, force: true });
        }
    });
});