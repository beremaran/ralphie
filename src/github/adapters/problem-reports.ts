import type { CommandRunnerService } from "../../process/ports.ts";
import type { ProblemReport, ReportTracker } from "../../reports/ports.ts";
import { withDisclaimer } from "../../issues/domain/hand-off.ts";

const UPSTREAM = "beremaran/ralphie";
const issueBody = (report: ProblemReport): string =>
    withDisclaimer(
        [
            `## Problem\n\n${report.description || "A problem was reported from Ralphie run history."}`,
            `## Diagnostics\n\nReport: ${report.id}\n\n\`\`\`json\n${JSON.stringify(report.bundle)}\n\`\`\``,
        ].join("\n\n"),
    );

/** Tracker writes stay deterministic; the repair session only edits source. */
export const makeProblemReportTracker = (
    runner: CommandRunnerService,
): ReportTracker => {
    const gh = async (
        args: readonly string[],
        stdin?: string,
    ): Promise<string> => {
        const result = await runner.run("gh", args, {
            ...(stdin === undefined ? {} : { stdin }),
            timeoutMs: 120000,
        });
        if (result.exitCode !== 0)
            throw new Error(result.stderr || "GitHub request failed.");
        return result.stdout.trim();
    };
    return {
        issue: async (report) => {
            const marker = `Ralphie report ${report.id}`;
            const existing = JSON.parse(
                await gh([
                    "issue",
                    "list",
                    "--repo",
                    UPSTREAM,
                    "--state",
                    "all",
                    "--search",
                    `${marker} in:title`,
                    "--json",
                    "number,url,title",
                ]),
            ) as { number: number; url: string; title: string }[];
            const found = existing.find((issue) =>
                issue.title.includes(marker),
            );
            if (found !== undefined) return found;
            const body = issueBody(report);
            if (body.length > 60000)
                throw new Error(
                    "Diagnostics exceed GitHub's issue size limit. Preview a smaller report without transcripts.",
                );
            const url = await gh(
                [
                    "issue",
                    "create",
                    "--repo",
                    UPSTREAM,
                    "--title",
                    report.description.trim() === ""
                        ? marker
                        : `${report.description.split("\n")[0]!.slice(0, 160)} (${marker})`,
                    "--body-file",
                    "-",
                ],
                body,
            );
            const match = /\/issues\/(\d+)$/.exec(url);
            if (match === null)
                throw new Error("GitHub did not return an issue link.");
            return { number: Number(match[1]), url };
        },
        destination: async () => {
            const repo = JSON.parse(
                await gh(["api", "--method", "GET", `repos/${UPSTREAM}`]),
            ) as {
                permissions?: { push?: boolean };
                default_branch: string;
                clone_url: string;
            };
            if (repo.permissions?.push === true)
                return {
                    owner: "beremaran",
                    pushUrl: repo.clone_url,
                    base: repo.default_branch,
                };
            const login = await gh([
                "api",
                "--method",
                "GET",
                "user",
                "--jq",
                ".login",
            ]);
            await gh([
                "repo",
                "fork",
                UPSTREAM,
                "--clone=false",
                "--remote=false",
            ]);
            const fork = JSON.parse(
                await gh(["api", "--method", "GET", `repos/${login}/ralphie`]),
            ) as { clone_url: string; parent?: { full_name: string } };
            if (fork.parent?.full_name !== UPSTREAM)
                throw new Error("The destination is not a fork of Ralphie.");
            return {
                owner: login,
                pushUrl: fork.clone_url,
                base: repo.default_branch,
            };
        },
        pullRequest: async ({ report, owner, branch, base, summary }) => {
            const head = `${owner}:${branch}`;
            const existing = JSON.parse(
                await gh([
                    "pr",
                    "list",
                    "--repo",
                    UPSTREAM,
                    "--head",
                    branch,
                    "--state",
                    "all",
                    "--json",
                    "url,headRepositoryOwner",
                ]),
            ) as {
                url: string;
                headRepositoryOwner: { login: string } | null;
            }[];
            const matching = existing.find(
                (pull) =>
                    pull.headRepositoryOwner?.login.toLowerCase() ===
                    owner.toLowerCase(),
            );
            if (matching !== undefined) return matching.url;
            return gh(
                [
                    "pr",
                    "create",
                    "--repo",
                    UPSTREAM,
                    "--head",
                    head,
                    "--base",
                    base,
                    "--title",
                    `Fix Ralphie report ${report.id}`,
                    "--body-file",
                    "-",
                ],
                withDisclaimer(
                    `${summary}\n\nCloses #${report.issueNumber}.\n\nVerified with bun run check. Report: ${report.id}.`,
                ),
            );
        },
    };
};