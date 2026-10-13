import type { GitDeliveryBranchService } from "../ports.ts";
import { requireSuccess } from "../../process/require-success.ts";
import type { CommandRunnerService } from "../../process/ports.ts";
import { RalphieError } from "../../shared/error.ts";

export const makeGitDeliveryBranchService = (
    runner: CommandRunnerService,
): GitDeliveryBranchService => ({
    prepare: async (repositoryPath, base, issueNumber) => {
        const git = (args: string[]) =>
            requireSuccess(
                runner,
                "git",
                ["-C", repositoryPath, ...args],
                "Failed to prepare the delivery branch.",
            );
        const branch = `ralphie/issue-${issueNumber}`;
        const status = await git(["status", "--porcelain=v1"]);
        if (status.stdout !== "")
            throw new RalphieError({
                message:
                    "Cannot prepare a delivery branch in a dirty checkout.",
            });
        const remote = await git([
            "ls-remote",
            "origin",
            `refs/heads/${branch}`,
        ]);
        if (remote.stdout !== "")
            throw new RalphieError({
                message: `Delivery branch ${branch} already exists; refusing to overwrite it.`,
            });
        await git(["checkout", "-b", branch, `refs/remotes/origin/${base}`]);
        return branch;
    },
});