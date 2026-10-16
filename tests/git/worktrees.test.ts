import { expect, test } from "bun:test";
import {
    access,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeGitRepositoryService } from "../../src/git/adapters/repository.ts";
import { makeGitDeliveryBranchService } from "../../src/git/adapters/delivery-branch.ts";
import { makeGitWorkingTreeService } from "../../src/git/adapters/working-tree.ts";
import { makeGitIssueCheckpointService } from "../../src/git/adapters/issue-checkpoint.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import { commitCleanGitBase } from "../shared/git-fixture.ts";

const git = async (path: string, ...args: string[]): Promise<string> => {
    const result = await CommandRunnerLive.run("git", ["-C", path, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
};

test("issue worktrees select delivery branches, detect session edits and leave the clone intact", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralphie-worktrees-"));
    try {
        const origin = join(root, "origin");
        const clone = join(root, "clone");
        const issue = join(root, "issues", "42");
        await mkdir(origin);
        await git(origin, "init", "-q");
        await commitCleanGitBase(origin, CommandRunnerLive, "develop");
        await git(root, "clone", "-q", origin, clone);
        const repositories = makeGitRepositoryService(CommandRunnerLive);
        await repositories.createWorktree(clone, issue, "develop");
        expect(await readFile(join(issue, ".git"), "utf8")).toStartWith(
            "gitdir: ",
        );
        expect(
            await makeGitDeliveryBranchService(CommandRunnerLive).prepare(
                issue,
                "develop",
                42,
            ),
        ).toBe("ralphie/issue-42");
        expect(await git(issue, "branch", "--show-current")).toBe(
            "ralphie/issue-42",
        );
        expect(await git(clone, "branch", "--show-current")).toBe("develop");
        const guard = makeGitWorkingTreeService(CommandRunnerLive);
        const before = await guard.fingerprint(issue);
        await writeFile(join(issue, "a.txt"), "session edit\n");
        expect(await guard.fingerprint(issue)).not.toBe(before);
        expect(await readFile(join(clone, "a.txt"), "utf8")).toBe("a\n");
        await repositories.removeWorktree(clone, issue);
        await expect(access(issue)).rejects.toThrow();
        expect(
            await git(clone, "worktree", "list", "--porcelain"),
        ).not.toContain(issue);
        expect(await git(clone, "status", "--porcelain")).toBe("");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
test("an issue worktree reports its head, rebuilds at a saved base sha, and restores to it when detached", async () => {
    const root = await mkdtemp(join(tmpdir(), "ralphie-worktree-resume-"));
    try {
        const origin = join(root, "origin");
        const clone = join(root, "clone");
        const issue = join(root, "issues", "42");
        await mkdir(origin);
        await git(origin, "init", "-q");
        const base = await commitCleanGitBase(
            origin,
            CommandRunnerLive,
            "develop",
        );
        await git(root, "clone", "-q", origin, clone);
        const repositories = makeGitRepositoryService(CommandRunnerLive);
        expect(await repositories.worktreeHead(issue)).toBeUndefined();
        await repositories.createWorktree(clone, issue, "develop");
        const head = await git(issue, "rev-parse", "HEAD");
        expect(await repositories.worktreeHead(issue)).toBe(head);

        await writeFile(join(issue, "a.txt"), "session edit\n");
        await git(issue, "add", "a.txt");
        await git(
            issue,
            "-c",
            "user.email=t@test.local",
            "-c",
            "user.name=T",
            "commit",
            "-q",
            "-m",
            "candidate",
        );
        expect(await repositories.worktreeHead(issue)).not.toBe(head);
        await repositories.removeWorktree(clone, issue);

        await repositories.createWorktree(clone, issue, head);
        expect(await git(issue, "rev-parse", "HEAD")).toBe(head);
        expect(base).toMatch(/^[0-9a-f]{40}$/);
        await writeFile(join(issue, "a.txt"), "dirty\n");
        await makeGitIssueCheckpointService(CommandRunnerLive).restore(issue, {
            branch: "develop",
            sha: head,
        });
        expect(await readFile(join(issue, "a.txt"), "utf8")).toBe("a\n");
        expect(await git(issue, "status", "--porcelain")).toBe("");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});