import type { GitBaseMergeService } from "../ports.ts";
import { GitRemoteSafetyError } from "../ports.ts";
import type { CommandRunnerService } from "../../process/ports.ts";
import { requireSuccess } from "../../process/require-success.ts";
import { parseRepositorySlug } from "../../github/repository.ts";
import { RalphieError } from "../../shared/error.ts";

const assertOwnedCheckout = (
    input: Parameters<GitBaseMergeService["merge"]>[0],
    branch: string,
    head: string,
    remote: string | undefined,
): void => {
    if (
        branch !== input.branch ||
        head !== input.expectedHead ||
        remote !== head
    )
        throw new GitRemoteSafetyError({
            kind: "diverged-base",
            policy: "require-expected-base",
            message: "Delivery branch moved outside Ralphie before base merge.",
        });
};

/** No rebase or push: the caller verifies the staged merge before committing it. */
export const makeGitBaseMergeService = (
    runner: CommandRunnerService,
): GitBaseMergeService => ({
    merge: async (input) => {
        const git = async (args: string[]) =>
            (
                await requireSuccess(
                    runner,
                    "git",
                    ["-C", input.repositoryPath, ...args],
                    "Failed to merge the latest base branch.",
                )
            ).stdout;
        const origin = parseRepositorySlug(
            await git(["remote", "get-url", "origin"]),
        ).slug;
        if (origin.toLowerCase() !== input.repository.toLowerCase())
            throw new RalphieError({
                message:
                    "Base merge origin does not match the issue repository.",
            });
        const branch = await git(["symbolic-ref", "--short", "HEAD"]);
        const head = await git(["rev-parse", "HEAD"]);
        const remote = (
            await git(["ls-remote", "origin", `refs/heads/${input.branch}`])
        ).split(/\s/)[0];
        assertOwnedCheckout(input, branch, head, remote);
        await git(["fetch", "--prune", "origin"]);
        const current = await runner.run("git", [
            "-C",
            input.repositoryPath,
            "merge-base",
            "--is-ancestor",
            `refs/remotes/origin/${input.base}`,
            "HEAD",
        ]);
        if (current.exitCode === 0) return "current";
        if (current.exitCode !== 1)
            throw new RalphieError({
                message: "Failed to inspect the latest base ancestry.",
            });
        const merge = await runner.run("git", [
            "-C",
            input.repositoryPath,
            "merge",
            "--no-commit",
            "--no-ff",
            `refs/remotes/origin/${input.base}`,
        ]);
        if (merge.exitCode === 0) return "staged";
        const conflicts = await git(["diff", "--name-only", "--diff-filter=U"]);
        if (merge.exitCode === 1 && conflicts !== "") return "conflicted";
        throw new RalphieError({
            message: `Failed to merge the latest base: ${merge.stderr}`,
        });
    },
});