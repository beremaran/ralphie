import type { GitDeliveryBranchService, GitDeliveryHistory } from "../ports.ts";
import { requireSuccess } from "../../process/require-success.ts";
import type { CommandRunnerService } from "../../process/ports.ts";
import { RalphieError } from "../../shared/error.ts";
import {
    deliveryBranchFor,
    type DeliveryCommit,
} from "../../issues/domain/delivery-adoption.ts";

/** Separates a commit's fields and the commits themselves in `git log` output. */
const FIELD = "\x1f";
const RECORD = "\x1e";

const parseCommits = (output: string): DeliveryCommit[] =>
    output
        .split(RECORD)
        .map((record) => record.replace(/^\n/, ""))
        .filter((record) => record.length > 0)
        .map((record) => {
            const [sha = "", parents = "", ...message] = record.split(FIELD);
            return {
                sha,
                parents: parents.split(" ").filter(Boolean).length,
                message: message.join(FIELD).trim(),
            };
        });

export const makeGitDeliveryBranchService = (
    runner: CommandRunnerService,
): GitDeliveryBranchService => {
    const gitIn = (repositoryPath: string, args: string[], message: string) =>
        requireSuccess(runner, "git", ["-C", repositoryPath, ...args], message);
    return {
        prepare: async (repositoryPath, base, issueNumber) => {
            const git = (args: string[]) =>
                gitIn(
                    repositoryPath,
                    args,
                    "Failed to prepare the delivery branch.",
                );
            const branch = deliveryBranchFor(issueNumber);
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
            await git([
                "checkout",
                "-b",
                branch,
                `refs/remotes/origin/${base}`,
            ]);
            return branch;
        },
        attach: async (repositoryPath, branch, head) => {
            await gitIn(
                repositoryPath,
                ["checkout", "-B", branch, head],
                "Failed to attach the adopted delivery branch.",
            );
        },
        inspect: async (repositoryPath, base, issueNumber) => {
            const branch = deliveryBranchFor(issueNumber);
            const remote = await gitIn(
                repositoryPath,
                ["ls-remote", "origin", `refs/heads/${branch}`],
                `Failed to read origin/${branch}.`,
            );
            if (remote.stdout.trim() === "") return undefined;
            await gitIn(
                repositoryPath,
                [
                    "fetch",
                    "-q",
                    "origin",
                    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
                    `+refs/heads/${base}:refs/remotes/origin/${base}`,
                ],
                `Failed to fetch origin/${branch}.`,
            );
            const head = (
                await gitIn(
                    repositoryPath,
                    ["rev-parse", `refs/remotes/origin/${branch}`],
                    `Failed to resolve origin/${branch}.`,
                )
            ).stdout.trim();
            const fixedPoint = (
                await gitIn(
                    repositoryPath,
                    ["merge-base", `refs/remotes/origin/${base}`, head],
                    `Failed to find the merge base of origin/${branch}.`,
                )
            ).stdout.trim();
            const log = await gitIn(
                repositoryPath,
                [
                    "log",
                    "--reverse",
                    `--format=%x1e%H${FIELD}%P${FIELD}%B`,
                    `${fixedPoint}..${head}`,
                ],
                `Failed to read the commits of origin/${branch}.`,
            );
            const history: GitDeliveryHistory = {
                head,
                fixedPoint,
                commits: parseCommits(log.stdout),
            };
            return history;
        },
    };
};