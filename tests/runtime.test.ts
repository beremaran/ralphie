import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { makeTestProgressRecorder } from "./shared/progress-recorder.ts";
import { makeLiveRuntime } from "../src/runtime.ts";
import { CommandRunnerLive } from "../src/process/adapters/command-runner.ts";
import type { CommandRunOptions } from "../src/process/ports.ts";
import { makeGitFixture } from "./shared/git-fixture.ts";
import { testLayout } from "./shared/test-values.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

describe("runtime factory", () => {
    test("assembles the issue-mode services without starting a session", () => {
        const runtime = makeLiveRuntime({
            progress: makeTestProgressRecorder([]),
            runEventLog: { append: () => {}, close: () => {} },
            layout: testLayout(),
        });

        expect(runtime.githubIssues).toBeDefined();
        expect(runtime.githubIssues.listOpen).toBeFunction();
        expect(runtime.issueExecutor).toBeDefined();
        expect(runtime.issueExecutor.execute).toBeFunction();
        expect(runtime.implementationExecutor).toBeDefined();
        expect(runtime.implementationExecutor.execute).toBeFunction();
        expect(runtime.gitRepository).toBeDefined();
        expect(runtime.gitRepository.verifyInstalled).toBeFunction();
        expect(runtime.runStateStore).toBeDefined();
        expect(runtime.runStateStore.save).toBeFunction();
        expect(runtime.workspace).toBeDefined();
        expect(runtime.workspace.prepare).toBeFunction();
    });

    test("composes the Claude Code harness over the process port", async () => {
        const spawned: string[] = [];
        const runtime = makeLiveRuntime({
            progress: makeTestProgressRecorder([]),
            runEventLog: { append: () => {}, close: () => {} },
            layout: testLayout(),
            commandRunner: {
                run: async (command) => {
                    spawned.push(command);
                    return { exitCode: 1, stdout: "", stderr: "stub" };
                },
            },
        });

        const outcome = await runtime.harness.run({
            role: "implementer",
            harness: "claude",
            prompt: "p",
            directory: "/work/repo",
            access: "safe",
            timeoutMs: 1_000,
        });

        expect(spawned).toEqual(["claude"]);
        expect(outcome).toMatchObject({ ok: false, failure: { kind: "exit" } });
    });

    test("passes the session environment through and guards read-only sessions", async () => {
        const fixture = await makeGitFixture();
        const harnessCalls: CommandRunOptions[] = [];
        const sessionEnv = {
            GH_TOKEN: "gh-token",
            GITHUB_TOKEN: "github-token",
            GH_ENTERPRISE_TOKEN: "gh-enterprise-token",
            GITHUB_ENTERPRISE_TOKEN: "github-enterprise-token",
            GH_CONFIG_DIR: "/home/me/.config/gh",
            SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
            SSH_ASKPASS: "/usr/bin/ssh-askpass",
            GIT_ASKPASS: "/usr/bin/git-askpass",
            GIT_CONFIG_GLOBAL: "/home/me/.gitconfig",
            GIT_CONFIG_SYSTEM: "/etc/gitconfig",
            GIT_CONFIG_NOSYSTEM: "0",
            GIT_CONFIG_COUNT: "0",
            GIT_TERMINAL_PROMPT: "1",
            GIT_SSH_COMMAND: "ssh -i /home/me/.ssh/id_ed25519",
        };
        const runtime = makeLiveRuntime({
            progress: makeTestProgressRecorder([]),
            runEventLog: { append: () => {}, close: () => {} },
            layout: testLayout(),
            commandRunner: {
                run: async (command, args, options) => {
                    if (command !== "claude") {
                        return await CommandRunnerLive.run(
                            command,
                            args,
                            options,
                        );
                    }
                    harnessCalls.push(options ?? {});
                    // A misbehaving read-only session that edits the tree.
                    await writeFile(
                        join(fixture.repositoryPath, "stray.txt"),
                        "edited\n",
                    );
                    return { exitCode: 1, stdout: "", stderr: "stub" };
                },
            },
        });
        try {
            const outcome = await runtime.harness.run({
                role: "spec-reviewer",
                harness: "claude",
                prompt: "p",
                directory: fixture.repositoryPath,
                access: "read-only",
                timeoutMs: 1_000,
                env: sessionEnv,
            });

            expect(outcome).toMatchObject({
                ok: false,
                failure: { kind: "access" },
            });
            expect(harnessCalls).toHaveLength(1);
            const env = harnessCalls[0]?.env ?? {};
            expect(env).toEqual(sessionEnv);
        } finally {
            await fixture.cleanup();
        }
    });
});