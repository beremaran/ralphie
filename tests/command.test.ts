import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";

import { runCli } from "../src/cli.ts";
import { HELP_TEXT, parseCliArgs, runCommand } from "../src/command.ts";
import { RalphieExitCode } from "../src/workflow/exit-code.ts";
import { RalphieError } from "../src/shared/error.ts";
import { makeFakeRunLockStore } from "./shared/run-lock-fake.ts";
import {
    recordingFactories,
    workflowErrorFor,
    workflowOptionsFor,
    writeConfigDirectory,
} from "./shared/config-fixture.ts";

describe("native CLI parser", () => {
    test("documents the shrunken command surface in help", () => {
        expect(HELP_TEXT).toContain("Usage: ralphie drain [owner/]repository");
        for (const option of [
            "--config <dir>",
            "--set <path=value>",
            "--output <mode>",
        ]) {
            expect(HELP_TEXT).toContain(option);
        }
        for (const removed of [
            "--model",
            "--thinking",
            "--branch",
            "--issue-label",
            "--issue-sort",
            "--verify-command",
            "--implementation-attempts",
            "--max-decomposition-depth",
            "--workspace",
            "--notify-hand-off",
            "--hand-off-label",
            "maintain-issues",
            "--max-issues",
            "--dry-run",
        ]) {
            expect(HELP_TEXT).not.toContain(removed);
        }
    });

    test("parses the repository, config path and repeatable --set", () => {
        const parsed = parseCliArgs([
            "drain",
            "owner/repository",
            "--config",
            "/etc/ralphie",
            "--set",
            "limits.reviewRounds=3",
            "--set=workspace=/tmp/w",
        ]);

        expect(parsed.help).toBe(false);
        expect(parsed.version).toBe(false);
        expect(parsed.options).toMatchObject({
            repo: "owner/repository",
            configDirectory: "/etc/ralphie",
            overrides: ["limits.reviewRounds=3", "workspace=/tmp/w"],
        });
    });

    test("names the config key that replaces each removed flag", () => {
        for (const [args, key] of [
            [["--branch", "main"], "branch in repos/<owner>/<repo>.yaml"],
            [["-b", "main"], "branch in repos/<owner>/<repo>.yaml"],
            [
                ["--verify-command=bun test"],
                "verify in repos/<owner>/<repo>.yaml",
            ],
            [["--issue-label", "bug"], "intake.requireLabels"],
            [["--issue-sort", "updated"], "intake.sort"],
            [
                ["--implementation-attempts", "2"],
                "limits.implementationAttempts",
            ],
            [
                ["--max-decomposition-depth", "4"],
                "limits.maxDecompositionDepth",
            ],
            [["--workspace", "/tmp/w"], "workspace"],
            [
                ["--model", "m"],
                "harnesses.<harness>.model or roles.<role>.model",
            ],
            [
                ["--thinking", "high"],
                "harnesses.<harness>.effort or roles.<role>.effort",
            ],
        ] as const) {
            const flag = (args[0] ?? "").split("=")[0];
            expect(() =>
                parseCliArgs(["drain", "owner/repository", ...args]),
            ).toThrow(
                `Option ${flag} was removed. Set ${key} in the config file instead, or override it for one run with --set.`,
            );
        }
    });

    test("explains that hand-offs replace the needs-attention flags", () => {
        expect(() =>
            parseCliArgs([
                "drain",
                "owner/repository",
                "--notify-needs-attention",
            ]),
        ).toThrow("Hand-offs are always on");
        expect(() =>
            parseCliArgs([
                "drain",
                "owner/repository",
                "--needs-attention-label",
                "x",
            ]),
        ).toThrow("labels.ready-for-human");
    });

    test("still rejects flags removed by earlier releases", () => {
        for (const args of [
            ["drain", "owner/repository", "--on-hand-off", "halt"],
            ["drain", "owner/repository", "--notify-hand-off"],
            ["drain", "owner/repository", "--hand-off-label", "blocked"],
            ["drain", "owner/repository", "--on-issue-failure", "continue"],
            ["drain", "owner/repository", "--mode", "issues"],
            ["drain", "owner/repository", "--max-attempts", "2"],
            ["drain", "owner/repository", "--pipeline-timeout", "10m"],
            ["drain", "owner/repository", "--duplicate-action", "close"],
            ["drain", "owner/repository", "--max-issues", "1"],
            ["drain", "owner/repository", "--dry-run"],
            ["drain", "owner/repository", "--resume", "state.json"],
            ["drain", "owner/repository", "--clean", "both"],
            [
                "drain",
                "owner/repository",
                "--implementation-fallback-model",
                "o/m",
            ],
        ]) {
            expect(() => parseCliArgs(args)).toThrow();
        }
    });

    test.each([
        ["--model", "harnesses.<harness>.model"],
        ["--thinking", "harnesses.<harness>.effort"],
    ])(
        "rejects %s and names the config keys that replace it",
        async (flag, key) => {
            const config = await writeConfigDirectory("{}");

            const error = await workflowErrorFor([
                "drain",
                "owner/repository",
                "--config",
                config,
                flag,
                "high",
            ]);

            expect(error.message).toContain(`Option ${flag} was removed`);
            expect(error.message).toContain(key);
        },
    );

    test("resolves the role assignments from harnesses and roles", async () => {
        const config = await writeConfigDirectory(`
harnesses:
  claude:
    model: opus
    effort: high
roles:
  reviewer:
    harness: claude
    model: sonnet
`);

        const options = await workflowOptionsFor([
            "drain",
            "owner/repository",
            "--config",
            config,
        ]);

        expect(options.roles.implementer).toEqual({
            harness: "claude",
            approval: "safe",
            model: "opus",
            effort: "high",
        });
        expect(options.roles["standards-reviewer"]).toEqual({
            harness: "claude",
            approval: "safe",
            model: "sonnet",
            effort: "high",
        });
    });

    test("passes the mapped triage labels to the workflow for hand-offs", async () => {
        const config = await writeConfigDirectory(
            "labels:\n  needs-info: waiting-on-reporter\n  ready-for-human: human-turn\n",
        );

        const options = await workflowOptionsFor([
            "drain",
            "owner/repository",
            "--config",
            config,
        ]);

        expect(options.handOffLabels).toEqual({
            "needs-info": "waiting-on-reporter",
            "ready-for-human": "human-turn",
            replaces: [
                "needs-triage",
                "waiting-on-reporter",
                "ready-for-agent",
                "human-turn",
                "wontfix",
            ],
        });
    });

    test("triage is off by default and opt-in per repository", async () => {
        const config = await writeConfigDirectory(
            "intake:\n  requireLabels: [backend]\nlabels:\n  ready-for-agent: afk\n",
            { "owner/triaged": "triage:\n  enabled: true\n" },
        );

        const off = await workflowOptionsFor([
            "drain",
            "owner/repository",
            "--config",
            config,
        ]);
        const on = await workflowOptionsFor([
            "drain",
            "owner/triaged",
            "--config",
            config,
        ]);

        expect(off.triage).toBeUndefined();
        expect(on.triage?.requireLabels).toEqual(["backend"]);
        expect(on.triage?.labels["ready-for-agent"]).toBe("afk");
    });

    test("rejects the former notifications section", async () => {
        const config = await writeConfigDirectory(
            "notifications:\n  enabled: true\n",
        );

        const error = await workflowErrorFor([
            "drain",
            "owner/repository",
            "--config",
            config,
        ]);

        expect(error.message).toContain("notifications");
    });

    test("keeps sensitive values verbatim in wrapped command errors", async () => {
        process.env.GH_TOKEN = "private-auth-token";
        const config = await writeConfigDirectory("{}");
        try {
            const failure = new RalphieError({
                message:
                    "Failed: Bearer private-value at https://example.test/api?token=query-secret; " +
                    "environment token private-auth-token leaked.",
            });
            const error = await runCommand(
                ["drain", "owner/repository", "--config", config],
                {
                    environment: {
                        XDG_STATE_HOME: join(dirname(config), "state"),
                    },
                    factories: recordingFactories(() => {}, {
                        runWorkflow: async () => {
                            throw failure;
                        },
                    }),
                },
            ).then(
                () => {
                    throw new Error("expected runCommand to reject");
                },
                (caught: unknown) => caught as Error,
            );
            expect(error.message).toContain("Bearer private-value");
            expect(error.message).toContain("query-secret");
            expect(error.message).toContain("private-auth-token");
            expect(error.cause).toBe(failure);
        } finally {
            process.exitCode = 0;
            delete process.env.GH_TOKEN;
        }
    });

    test("emits thrown error text verbatim on stderr", async () => {
        const originalWrite = process.stderr.write.bind(process.stderr);
        const written: string[] = [];
        try {
            process.stderr.write = ((text: string) => {
                written.push(text);
                return true;
            }) as typeof process.stderr.write;
            process.exitCode = 0;
            await runCli(["not-a-slug Bearer private-value"]);
            const output = written.join("");
            expect(output).toContain("Bearer private-value");
            expect(process.exitCode).toBe(RalphieExitCode.Failure);
        } finally {
            process.stderr.write = originalWrite;
            process.exitCode = 0;
        }
    });

    test("answers --help and --version without a config file", async () => {
        const written: string[] = [];
        const output = {
            stdout: (text: string) => written.push(text),
            stderr: (text: string) => written.push(text),
        };
        const isolated = {
            output,
            environment: {},
            homeDirectory: "/nonexistent/ralphie-test-home",
        };

        await runCommand(["--help"], isolated);
        await runCommand(["--version", "--output", "json"], isolated);

        expect(written[0]).toBe(HELP_TEXT);
        expect(JSON.parse(written[1] ?? "")).toHaveProperty("version");
    });

    test("parses every supported output mode", () => {
        expect(
            parseCliArgs(["drain", "owner/repository"]).options,
        ).toMatchObject({
            json: false,
        });
        expect(
            parseCliArgs(["drain", "owner/repository", "--output", "default"])
                .options,
        ).toMatchObject({ json: false });
        expect(
            parseCliArgs(["drain", "owner/repository", "--output", "json"])
                .options,
        ).toMatchObject({ json: true });
        for (const removed of ["verbose", "quiet", "trace"]) {
            expect(() =>
                parseCliArgs([
                    "drain",
                    "owner/repository",
                    "--output",
                    removed,
                ]),
            ).toThrow();
        }
    });
});

describe("drain command surface", () => {
    test("bare ralphie prints help", async () => {
        const written: string[] = [];
        await runCommand([], {
            output: {
                stdout: (text) => written.push(text),
                stderr: (text) => written.push(text),
            },
            environment: {},
            homeDirectory: "/nonexistent/ralphie-test-home",
        });
        expect(written).toEqual([HELP_TEXT]);
    });

    test("ralphie owner/repo points at ralphie drain owner/repo", () => {
        expect(() => parseCliArgs(["owner/repo"])).toThrow(
            "ralphie drain owner/repo",
        );
    });

    test("drain needs exactly one repository", () => {
        expect(() => parseCliArgs(["drain"])).toThrow("Missing repository");
        expect(() => parseCliArgs(["drain", "a/b", "c/d"])).toThrow(
            "Unexpected argument: c/d",
        );
        expect(() => parseCliArgs(["init", "a/b"])).toThrow();
    });

    test("an untracked repository fails with a hint", async () => {
        const config = await writeConfigDirectory("{}");
        const error = await workflowErrorFor([
            "drain",
            "acme/unknown",
            "--config",
            config,
        ]);
        expect(error.message).toContain("is not tracked");
    });

    test("--set reaches the repository's effective settings", async () => {
        const config = await writeConfigDirectory("{}");
        const options = await workflowOptionsFor([
            "drain",
            "owner/repository",
            "--config",
            config,
            "--set",
            "limits.reviewRounds=7",
        ]);
        expect(options.reviewRounds).toBe(7);
    });

    test("a live server's lock fails the drain, naming its URL", async () => {
        const config = await writeConfigDirectory("{}");
        const lock = makeFakeRunLockStore(() => true);
        lock.seed({
            kind: "held",
            record: {
                pid: 4242,
                kind: "server",
                url: "http://127.0.0.1:4100",
                startedAt: "2026-10-13T00:00:00.000Z",
            },
        });
        const error = await workflowErrorFor(
            ["drain", "owner/repository", "--config", config],
            { factories: { makeRunLock: () => lock } },
        );
        expect(error.message).toContain("http://127.0.0.1:4100");
        expect(lock.held().kind).toBe("held");
    });

    test("a dead holder's lock is taken over with a notice and removed on exit", async () => {
        const config = await writeConfigDirectory("{}");
        const lock = makeFakeRunLockStore(() => false);
        lock.seed({
            kind: "held",
            record: {
                pid: 4242,
                kind: "drain",
                startedAt: "2026-10-13T00:00:00.000Z",
            },
        });
        const stderr: string[] = [];
        await workflowOptionsFor(
            ["drain", "owner/repository", "--config", config],
            {
                output: { stdout: () => {}, stderr: (t) => stderr.push(t) },
                factories: { makeRunLock: () => lock },
            },
        );
        expect(stderr.join("")).toContain("Taking over");
        expect(lock.held()).toEqual({ kind: "absent" });
    });
});
test("run accepts server flags and rejects JSON output, overrides and server flags on drain", () => {
    expect(
        parseCliArgs([
            "run",
            "--open",
            "--port",
            "0",
            "--host",
            "0.0.0.0",
            "--config",
            "/tmp/settings",
        ]),
    ).toMatchObject({
        run: true,
        server: { open: true, port: 0, host: "0.0.0.0" },
        options: { configDirectory: "/tmp/settings" },
    });
    for (const args of [
        ["run", "--output", "json"],
        ["run", "--set", "branch=main"],
        ["run", "--port", "65536"],
        ["drain", "a/b", "--open"],
    ]) {
        expect(() => parseCliArgs(args)).toThrow();
    }
});

test("run binds before locking, prints one launch URL and removes its token-free lock on shutdown", async () => {
    const controller = new AbortController();
    const lock = makeFakeRunLockStore();
    const records: unknown[] = [];
    const lines: string[] = [];
    await runCommand(["run", "--port", "0"], {
        signal: controller.signal,
        factories: {
            makeRunLock: () => ({
                ...lock,
                create: async (record) => {
                    expect((await fetch(record.url!)).status).toBe(401);
                    records.push(record);
                    return lock.create(record);
                },
            }),
        },
        output: {
            stdout: (line) => {
                lines.push(line);
                controller.abort();
            },
            stderr: () => {},
        },
    });
    expect(lines).toHaveLength(1);
    const launch = new URL(lines[0]!.trim());
    expect(launch.searchParams.get("token")!.length).toBeGreaterThanOrEqual(32);
    expect(JSON.stringify(records)).not.toContain(
        launch.searchParams.get("token")!,
    );
    expect(records[0]).toMatchObject({
        kind: "server",
        pid: process.pid,
        url: `${launch.origin}/`,
    });
    expect(lock.held()).toEqual({ kind: "absent" });
});
test("run refuses a drain's live lock naming its pid", async () => {
    const lock = makeFakeRunLockStore(() => true);
    lock.seed({
        kind: "held",
        record: {
            pid: 45678,
            kind: "drain",
            startedAt: "2026-01-01T00:00:00Z",
        },
    });
    const output: string[] = [];
    await expect(
        runCommand(["run", "--port", "0"], {
            factories: { makeRunLock: () => lock },
            output: { stdout: (text) => output.push(text), stderr: () => {} },
        }),
    ).rejects.toThrow("45678");
    expect(output).toEqual([]);
    expect(lock.held().kind).toBe("held");
});