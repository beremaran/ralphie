import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeReportWorkspace } from "../../src/git/adapters/report-workspace.ts";
import { makeGitWorkingTreeService } from "../../src/git/adapters/working-tree.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import type { CommandRunnerService } from "../../src/process/ports.ts";

const SOURCE = "https://github.com/beremaran/ralphie.git";
const fixture = async (mutateDuringCheck = false, realBun = false) => {
    const root = await mkdtemp(join(tmpdir(), "ralphie-repair-git-"));
    const seed = join(root, "seed");
    const remote = join(root, "remote.git");
    await mkdir(seed);
    const git = async (args: string[], cwd = seed) => {
        const result = await CommandRunnerLive.run("git", args, { cwd });
        if (result.exitCode !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
    };
    await git(["init", "--initial-branch=main"]);
    await git(["config", "user.name", "Test"]);
    await git(["config", "user.email", "test@example.invalid"]);
    await writeFile(join(seed, "README.md"), "Before\n");
    await git(["add", "."]);
    await git(["commit", "-m", "Initial"]);
    await git(["init", "--bare", remote]);
    const calls: string[][] = [];
    const runner: CommandRunnerService = {
        run: async (command, args, options) => {
            if (command === process.execPath) {
                if (realBun && args[0] === "run")
                    return CommandRunnerLive.run(command, args, {
                        ...options,
                        env: {
                            PATH: `${join(root, "bad-bin")}:${process.env.PATH}`,
                            ...options?.env,
                        },
                    });
                if (mutateDuringCheck && args[0] === "run")
                    await writeFile(
                        join(options!.cwd!, "README.md"),
                        "Modified by verifier\n",
                    );
                return { exitCode: 0, stdout: "", stderr: "" };
            }
            calls.push([...args]);
            if (args[0] === "clone") {
                const result = await CommandRunnerLive.run(
                    command,
                    args.map((arg) => (arg === SOURCE ? seed : arg)),
                    options,
                );
                await git(
                    ["remote", "set-url", "origin", SOURCE],
                    args.at(-1)!,
                );
                return result;
            }
            return CommandRunnerLive.run(command, args, options);
        },
    };
    const workspace = makeReportWorkspace(
        join(root, "managed"),
        runner,
        makeGitWorkingTreeService(runner),
    );
    const signal = new AbortController().signal;
    return { root, seed, remote, git, workspace, signal, calls };
};

test("managed repair creates source automatically and pushes only its isolated branch", async () => {
    const f = await fixture();
    try {
        const work = await f.workspace.prepare("report-1", "main", f.signal);
        await writeFile(join(work.directory, "README.md"), "Fixed\n");
        await f.workspace.assertUncommitted(work.directory, f.signal);
        await f.workspace.verify(work.directory, f.signal);
        await f.workspace.publish({
            ...work,
            pushUrl: f.remote,
            signal: f.signal,
        });
        expect(
            await f.git([
                "--git-dir",
                f.remote,
                "show",
                "refs/heads/ralphie/report-report-1:README.md",
            ]),
        ).toBe("Fixed");
        expect(
            await f.git(["log", "-1", "--format=%an <%ae>"], work.directory),
        ).toBe("Ralphie <ralphie@ralphie.invalid>");
        expect(await readFile(join(f.seed, "README.md"), "utf8")).toBe(
            "Before\n",
        );
        const push = f.calls.find((args) => args.includes("push"));
        expect(push).toContain("HEAD:refs/heads/ralphie/report-report-1");
        expect(push).not.toContain("--force");
        expect(push).toContain("credential.helper=!gh auth git-credential");
    } finally {
        await rm(f.root, { recursive: true, force: true });
    }
});
test("agent-created commits are rejected before review and delivery", async () => {
    const f = await fixture();
    try {
        const work = await f.workspace.prepare("report-2", "main", f.signal);
        await writeFile(
            join(work.directory, "README.md"),
            "Unexpected commit\n",
        );
        await f.git(["add", "."], work.directory);
        await f.git(["commit", "-m", "Agent committed"], work.directory);
        await expect(
            f.workspace.assertUncommitted(work.directory, f.signal),
        ).rejects.toThrow("changed HEAD");
        await expect(
            f.workspace.publish({
                ...work,
                pushUrl: f.remote,
                signal: f.signal,
            }),
        ).rejects.toThrow("changed HEAD");
        expect(f.calls.some((args) => args.includes("push"))).toBe(false);
    } finally {
        await rm(f.root, { recursive: true, force: true });
    }
});
test("a check that modifies reviewed source prevents publication", async () => {
    const f = await fixture(true);
    try {
        const work = await f.workspace.prepare("report-3", "main", f.signal);
        await expect(
            f.workspace.verify(work.directory, f.signal),
        ).rejects.toThrow("changed the reviewed source");
        expect(f.calls.some((args) => args.includes("push"))).toBe(false);
    } finally {
        await rm(f.root, { recursive: true, force: true });
    }
});
test("review evidence includes deletions and untracked additions without trimming patch bytes", async () => {
    const f = await fixture();
    try {
        const work = await f.workspace.prepare(
            "review-evidence",
            "main",
            f.signal,
        );
        await rm(join(work.directory, "README.md"));
        await writeFile(
            join(work.directory, "new.txt"),
            "New evidence with trailing space \n",
        );
        const patch = await f.workspace.reviewDiff(work.directory, f.signal);
        expect(patch).toContain("deleted file mode");
        expect(patch).toContain("-Before\n");
        expect(patch).toContain("new file mode");
        expect(patch).toEndWith("+New evidence with trailing space \n");
        expect(await f.git(["diff", "--name-only"], work.directory)).toBe("");
    } finally {
        await rm(f.root, { recursive: true, force: true });
    }
});
test("repair verification uses the running Bun even when PATH contains a broken npm shim", async () => {
    const f = await fixture(false, true);
    try {
        await mkdir(join(f.root, "bad-bin"));
        await writeFile(
            join(f.root, "bad-bin", "bun"),
            "#!/bin/sh\necho broken-bun >&2\nexit 1\n",
            { mode: 0o755 },
        );
        const work = await f.workspace.prepare("bun-path", "main", f.signal);
        await writeFile(
            join(work.directory, "package.json"),
            JSON.stringify({ scripts: { check: "bun --version" } }),
        );
        await f.workspace.verify(work.directory, f.signal);
    } finally {
        await rm(f.root, { recursive: true, force: true });
    }
});