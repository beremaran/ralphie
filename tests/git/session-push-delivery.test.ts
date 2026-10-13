import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeGitIssueOperationsService } from "../../src/git/adapters/issue-operations.ts";
import { makeGitRemoteSafetyService } from "../../src/git/adapters/remote-safety.ts";
import { makeGitRepositoryService } from "../../src/git/adapters/repository.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import type { CommandRunnerService } from "../../src/process/ports.ts";
import { makeGitDeliveryBranchService } from "../../src/git/adapters/delivery-branch.ts";
import { commitCleanGitBase } from "../shared/git-fixture.ts";

const ORIGIN_URL = "https://github.com/owner/repository.git";

const run = async (cwd: string, ...args: string[]): Promise<string> => {
    const result = await CommandRunnerLive.run("git", ["-C", cwd, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
};

const prepareLocalRemote = async () => {
    const root = await mkdtemp(join(tmpdir(), "ralphie-push-"));
    const remote = join(root, "remote.git");
    const work = join(root, "work");
    const commands: string[][] = [];
    try {
        await run(root, "init", "-q", "--bare", remote);
        await run(root, "clone", "-q", remote, work);
        const baseSha = await commitCleanGitBase(
            work,
            CommandRunnerLive,
            "main",
        );
        await run(work, "push", "-q", "origin", "main");

        const runner: CommandRunnerService = {
            run: async (command, args, options) => {
                commands.push([...args]);
                const operation = args[0] === "-C" ? args.slice(2) : args;
                if (operation.join(" ") === "remote get-url origin") {
                    return {
                        stdout: `${ORIGIN_URL}\n`,
                        stderr: "",
                        exitCode: 0,
                    };
                }
                const rewritten = [...args];
                const pushIndex = operation.indexOf("push");
                const originIndex = rewritten.indexOf(ORIGIN_URL);
                if (pushIndex >= 0 && originIndex >= 0) {
                    rewritten[originIndex] = remote;
                }
                return CommandRunnerLive.run(command, rewritten, options);
            },
        };

        const prepared = await makeGitRepositoryService(runner).prepare(
            "owner/repository",
            "main",
            root,
            work,
        );
        return {
            root,
            remote,
            work,
            baseSha,
            prepared,
            commands,
            runner,
            cleanup: () => rm(root, { recursive: true, force: true }),
        };
    } catch (cause) {
        await rm(root, { recursive: true, force: true });
        throw cause;
    }
};

test("workspace preparation preserves origin's push URL and delivery is non-force and verified", async () => {
    const harness = await prepareLocalRemote();
    try {
        const { prepared, work, remote, runner, commands } = harness;
        expect(prepared).toMatchObject({
            path: work,
            branch: "main",
            cloned: false,
            branchChanged: false,
            cleaned: false,
        });
        expect(await run(work, "remote", "get-url", "--push", "origin")).toBe(
            await run(work, "remote", "get-url", "origin"),
        );

        await writeFile(join(work, "b.txt"), "b\n");
        await run(work, "add", ".");
        await run(work, "commit", "-q", "-m", "change");
        const sha = await run(work, "rev-parse", "HEAD");

        await makeGitIssueOperationsService(runner).push(work, "main", sha);

        expect(await run(remote, "rev-parse", "refs/heads/main")).toBe(sha);
        expect(await run(work, "rev-parse", "refs/remotes/origin/main")).toBe(
            sha,
        );
        expect(
            commands.some(
                (args) =>
                    args.includes("--no-force") && args.includes(ORIGIN_URL),
            ),
        ).toBe(true);
    } finally {
        await harness.cleanup();
    }
});

test("delivery branches start at the configured base and refuse existing remote work", async () => {
    const harness = await prepareLocalRemote();
    try {
        const { work, remote, baseSha, runner, commands } = harness;
        const branches = makeGitDeliveryBranchService(runner);
        expect(await branches.prepare(work, "main", 7)).toBe("ralphie/issue-7");
        expect(await run(work, "rev-parse", "HEAD")).toBe(baseSha);
        await writeFile(join(work, "candidate.txt"), "candidate\n");
        const operations = makeGitIssueOperationsService(runner);
        await operations.stageAll(work);
        const commit = await operations.commit(work, {
            subject: "Implement issue",
            body: "Ralphie-Run: run-7",
        });
        await makeGitRemoteSafetyService(runner).verifyDirectPush({
            repository: "owner/repository",
            repositoryPath: work,
            branch: "ralphie/issue-7",
            intendedBaseSha: baseSha,
            expectedCommitSha: commit.sha,
            allowMissingBranch: true,
        });
        await operations.push(work, "ralphie/issue-7", commit.sha);
        expect(await run(remote, "rev-parse", "refs/heads/main")).toBe(baseSha);
        expect(
            await run(remote, "rev-parse", "refs/heads/ralphie/issue-7"),
        ).toBe(commit.sha);
        expect(await run(work, "log", "-1", "--format=%B")).toContain(
            "Ralphie-Run: run-7",
        );
        await expect(branches.prepare(work, "main", 7)).rejects.toThrow(
            "already exists",
        );
        expect(commands.some((args) => args.includes("--force"))).toBe(false);
    } finally {
        await harness.cleanup();
    }
});