import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGitBaseMergeService } from "../../src/git/adapters/base-merge.ts";
import { makeGitRemoteSafetyService } from "../../src/git/adapters/remote-safety.ts";
import { makeGitIssueOperationsService } from "../../src/git/adapters/issue-operations.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import type { CommandRunnerService } from "../../src/process/ports.ts";
import { commitCleanGitBase } from "../shared/git-fixture.ts";

const git = async (path: string, ...args: string[]): Promise<string> => {
    const result = await CommandRunnerLive.run("git", ["-C", path, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
};

test.each([false, true])(
    "base updates preserve delivery ancestry and expose conflicts (conflict=%s)",
    async (conflict) => {
        const root = await mkdtemp(join(tmpdir(), "ralphie-base-merge-"));
        try {
            const origin = join(root, "origin");
            const clone = join(root, "clone");
            await mkdir(origin);
            await git(origin, "init", "-q");
            await commitCleanGitBase(origin, CommandRunnerLive, "develop");
            await git(root, "clone", "-q", origin, clone);
            await git(clone, "config", "user.name", "Ralphie Test");
            await git(clone, "config", "user.email", "test@example.com");
            await git(clone, "config", "commit.gpgsign", "false");
            await git(clone, "checkout", "-b", "ralphie/issue-42");
            await writeFile(
                join(clone, conflict ? "a.txt" : "feature.txt"),
                "delivery change\n",
            );
            await git(clone, "add", ".");
            await git(clone, "commit", "-qm", "candidate");
            const head = await git(clone, "rev-parse", "HEAD");
            await git(clone, "push", "-q", "origin", "ralphie/issue-42");
            await writeFile(join(origin, "a.txt"), "base change\n");
            await git(origin, "commit", "-am", "base moved", "-q");
            const base = await git(origin, "rev-parse", "HEAD");
            const runner: CommandRunnerService = {
                run: async (command, args, options) =>
                    args.slice(-3).join(" ") === "remote get-url origin"
                        ? {
                              exitCode: 0,
                              stdout: "https://github.com/owner/repo.git",
                              stderr: "",
                          }
                        : CommandRunnerLive.run(command, args, options),
            };
            expect(
                await makeGitBaseMergeService(runner).merge({
                    repository: "owner/repo",
                    repositoryPath: clone,
                    branch: "ralphie/issue-42",
                    base: "develop",
                    expectedHead: head,
                }),
            ).toBe(conflict ? "conflicted" : "staged");
            expect(await git(clone, "rev-parse", "HEAD")).toBe(head);
            expect(await git(clone, "rev-parse", "MERGE_HEAD")).toBe(base);
            if (conflict)
                await writeFile(
                    join(clone, "a.txt"),
                    "base change\ndelivery change\n",
                );
            const operations = makeGitIssueOperationsService(CommandRunnerLive);
            await operations.stageAll(clone);
            const commit = await operations.commit(clone, {
                subject: conflict
                    ? "Resolve base merge conflicts"
                    : "Merge develop into delivery branch",
                body: "Ralphie-Run: run-1",
            });
            expect(await git(clone, "rev-parse", "HEAD^1")).toBe(head);
            expect(await git(clone, "rev-parse", "HEAD^2")).toBe(base);
            await expect(
                makeGitRemoteSafetyService(runner).verifyDirectPush({
                    repository: "owner/repo",
                    repositoryPath: clone,
                    branch: "ralphie/issue-42",
                    intendedBaseSha: head,
                    expectedCommitSha: commit.sha,
                    allowBaseMerge: true,
                }),
            ).resolves.toMatchObject({ pushMode: "non-force" });
            await expect(
                makeGitRemoteSafetyService(runner).verifyDirectPush({
                    repository: "owner/repo",
                    repositoryPath: clone,
                    branch: "ralphie/issue-42",
                    intendedBaseSha: base,
                    expectedCommitSha: commit.sha,
                    allowBaseMerge: true,
                }),
            ).rejects.toThrow("first parent");
            expect(await readFile(join(clone, "a.txt"), "utf8")).toContain(
                "base change",
            );
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);