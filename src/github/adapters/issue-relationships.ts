import type { Octokit } from "octokit";

import { RalphieError } from "../../shared/error.ts";
import { mapGitHubIssue } from "./issues.ts";
import type { GitHubIssue } from "../domain.ts";
import type { GitHubIssueRelationshipService } from "../ports.ts";
import { parseRepositorySlug } from "../repository.ts";
import type { GitHubSession } from "./session.ts";

const repositoryParameters = (repository: string) => {
    const { slug } = parseRepositorySlug(repository);
    const [owner, repo] = slug.split("/") as [string, string];
    return { owner, repo };
};

const relationshipError = (message: string, cause: unknown): RalphieError =>
    cause instanceof RalphieError
        ? cause
        : new RalphieError({ message, cause });

const listSubIssues = async (
    client: Octokit,
    repository: string,
    issueNumber: number,
): Promise<ReadonlyArray<GitHubIssue>> => {
    const parameters = repositoryParameters(repository);
    try {
        const records = (await client.paginate(
            "GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues",
            {
                ...parameters,
                issue_number: issueNumber,
                per_page: 100,
            },
        )) as ReadonlyArray<Parameters<typeof mapGitHubIssue>[0]>;
        return records.map((record) => mapGitHubIssue(record));
    } catch (cause) {
        throw relationshipError(
            `Failed to list the native sub-issues of #${issueNumber}; this requires GitHub sub-issues support.`,
            cause,
        );
    }
};

const listBlockedBy = async (
    client: Octokit,
    repository: string,
    issueNumber: number,
): Promise<ReadonlyArray<GitHubIssue>> => {
    const parameters = repositoryParameters(repository);
    try {
        const records = (await client.paginate(
            "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by",
            {
                ...parameters,
                issue_number: issueNumber,
                per_page: 100,
            },
        )) as ReadonlyArray<Parameters<typeof mapGitHubIssue>[0]>;
        return records.map((record) => mapGitHubIssue(record));
    } catch (cause) {
        throw relationshipError(
            `Failed to list the native dependencies blocking #${issueNumber}; this requires GitHub issue-dependencies support.`,
            cause,
        );
    }
};

export const makeGitHubIssueRelationshipService = (
    session: GitHubSession,
): GitHubIssueRelationshipService => {
    const api = () => session.client();
    return {
        listSubIssues: (repository, issueNumber) =>
            listSubIssues(api(), repository, issueNumber),
        listBlockedBy: (repository, issueNumber) =>
            listBlockedBy(api(), repository, issueNumber),
    };
};