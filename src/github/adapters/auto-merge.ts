import type { GitHubMergeService } from "../ports.ts";
import { GitHubDeliveryError } from "../ports.ts";
import type { GitHubSession } from "./session.ts";
import { parseRepositorySlug } from "../repository.ts";
import { errorMessage, RalphieError } from "../../shared/error.ts";

type RequiredCheck = {
    readonly context: string;
    readonly appId?: number | null;
};
type Check = {
    readonly __typename: "CheckRun" | "StatusContext";
    readonly name?: string;
    readonly context?: string;
    readonly isRequired: boolean;
    readonly status?: string;
    readonly conclusion?: string | null;
    readonly state?: string;
    readonly detailsUrl?: string;
    readonly targetUrl?: string;
    readonly checkSuite?: {
        readonly app: { readonly databaseId: number } | null;
    };
};
type CheckResponse = {
    readonly repository: {
        readonly pullRequest: {
            readonly baseRef: {
                readonly branchProtectionRule: {
                    readonly requiredStatusChecks: ReadonlyArray<{
                        readonly context: string;
                        readonly app: { readonly databaseId: number } | null;
                    }>;
                } | null;
            } | null;
            readonly commits: {
                readonly nodes: ReadonlyArray<{
                    readonly commit: {
                        readonly oid: string;
                        readonly statusCheckRollup: {
                            readonly contexts: {
                                readonly nodes: ReadonlyArray<Check>;
                                readonly pageInfo: {
                                    readonly hasNextPage: boolean;
                                    readonly endCursor?: string;
                                };
                            };
                        } | null;
                    };
                }>;
            };
        };
    };
};
const checkQuery = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
 repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
 baseRef { branchProtectionRule { requiredStatusChecks { context app { databaseId } } } }
 commits(last:1) { nodes { commit { oid statusCheckRollup { contexts(first:100,after:$cursor) {
 nodes { __typename ... on CheckRun { name isRequired(pullRequestNumber:$number) status conclusion detailsUrl checkSuite { app { databaseId } } }
 ... on StatusContext { context isRequired(pullRequestNumber:$number) state targetUrl } }
 pageInfo { hasNextPage endCursor }
 } } } } }
 } }
}`;
const httpStatus = (error: unknown): number | undefined =>
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
        ? error.status
        : undefined;
// GitHub Free private repositories cannot have rulesets. Match only the
// endpoint's explicit plan refusal; permission and rate-limit errors stay fatal.
const rulesetsUnavailable = (error: unknown): boolean => {
    const message =
        "Upgrade to GitHub Pro or make this repository public to enable this feature.";
    return (
        httpStatus(error) === 403 &&
        [
            message,
            `${message} - https://docs.github.com/rest/repos/rules#get-rules-for-a-branch`,
        ].includes(errorMessage(error))
    );
};
const checkName = (check: Check): string =>
    check.name ?? check.context ?? "Unnamed required check";
const checkState = (check: Check): "passed" | "pending" | "failed" => {
    if (check.__typename === "StatusContext") {
        if (check.state === "SUCCESS") return "passed";
        return check.state === "PENDING" || check.state === "EXPECTED"
            ? "pending"
            : "failed";
    }
    if (check.status !== "COMPLETED") return "pending";
    return ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(check.conclusion ?? "")
        ? "passed"
        : "failed";
};
const matches = (check: Check, required: RequiredCheck): boolean => {
    if (checkName(check) !== required.context) return false;
    if (
        required.appId === undefined ||
        required.appId === null ||
        required.appId === -1
    )
        return true;
    return (
        check.checkSuite?.app?.databaseId === required.appId ||
        (check.__typename === "StatusContext" && check.isRequired)
    );
};
const summarizeChecks = (
    checks: ReadonlyArray<Check>,
    required: ReadonlyArray<RequiredCheck>,
) => {
    const needed = checks.filter(
        (check) =>
            check.isRequired || required.some((rule) => matches(check, rule)),
    );
    const failures = needed
        .filter((check) => checkState(check) === "failed")
        .map(
            (check) =>
                `${checkName(check)}: ${check.conclusion ?? check.state}${(check.detailsUrl ?? check.targetUrl) ? ` (${check.detailsUrl ?? check.targetUrl})` : ""}`,
        );
    if (failures.length > 0) return { state: "failed" as const, failures };
    const missing = required.some(
        (rule) => !needed.some((check) => matches(check, rule)),
    );
    return {
        state:
            missing || needed.some((check) => checkState(check) === "pending")
                ? ("pending" as const)
                : ("passed" as const),
        failures,
    };
};

export const makeGitHubMergeService = (
    session: GitHubSession,
): GitHubMergeService => {
    const parameters = (repository: string) => {
        const parsed = parseRepositorySlug(repository);
        return { owner: parsed.owner, repo: parsed.name };
    };
    const mergeMethod = async (
        repository: string,
    ): Promise<"squash" | "merge" | undefined> => {
        const { data } = await session
            .client()
            .rest.repos.get(parameters(repository));
        if (data.allow_squash_merge) return "squash";
        return data.allow_merge_commit ? "merge" : undefined;
    };
    const requiredChecks: GitHubMergeService["requiredChecks"] = async (
        repository,
        pr,
        head,
        base,
    ) => {
        const rules = await session
            .client()
            .paginate(session.client().rest.repos.getBranchRules, {
                ...parameters(repository),
                branch: base,
                per_page: 100,
            })
            .catch(async (error: unknown) => {
                if (!rulesetsUnavailable(error)) throw error;
                const { data } = await session
                    .client()
                    .rest.repos.get(parameters(repository));
                if (data.private !== true) throw error;
                return [];
            });
        const required: RequiredCheck[] = rules.flatMap((rule) =>
            rule.type === "required_status_checks"
                ? (rule.parameters?.required_status_checks ?? []).map(
                      (check) => ({
                          context: check.context,
                          appId: check.integration_id,
                      }),
                  )
                : [],
        );
        const checks: Check[] = [];
        let cursor: string | undefined;
        do {
            const response = await session
                .client()
                .graphql<CheckResponse>(checkQuery, {
                    ...parameters(repository),
                    number: pr.number,
                    cursor,
                });
            const pull = response.repository.pullRequest;
            const commit = pull.commits.nodes[0]?.commit;
            if (commit?.oid !== head) return { state: "pending", failures: [] };
            required.push(
                ...(
                    pull.baseRef?.branchProtectionRule?.requiredStatusChecks ??
                    []
                ).map((check) => ({
                    context: check.context,
                    appId: check.app?.databaseId,
                })),
            );
            const contexts = commit.statusCheckRollup?.contexts;
            checks.push(...(contexts?.nodes ?? []));
            cursor = contexts?.pageInfo.hasNextPage
                ? contexts.pageInfo.endCursor
                : undefined;
        } while (cursor !== undefined);
        return summarizeChecks(checks, required);
    };
    const service: GitHubMergeService = {
        requiredChecks,
        read: async (repository, pr, base) => {
            const { data } = await session.client().rest.pulls.get({
                ...parameters(repository),
                pull_number: pr.number,
            });
            const mergedSha = data.merged
                ? (data.merge_commit_sha ?? undefined)
                : undefined;
            if (data.merged && mergedSha === undefined)
                throw new RalphieError({
                    message: "Merged pull request has no merge commit.",
                });
            if (mergedSha === undefined)
                return { headSha: data.head.sha, mergedSha, contained: false };
            const comparison = await session
                .client()
                .rest.repos.compareCommitsWithBasehead({
                    ...parameters(repository),
                    basehead: `${mergedSha}...${base}`,
                });
            return {
                headSha: data.head.sha,
                mergedSha,
                contained: ["ahead", "identical"].includes(
                    comparison.data.status,
                ),
            };
        },
        merge: async (repository, pr, headSha, message) => {
            const method = await mergeMethod(repository);
            if (method === undefined) return "policy-blocked";
            try {
                const { data } = await session.client().rest.pulls.merge({
                    ...parameters(repository),
                    pull_number: pr.number,
                    sha: headSha,
                    merge_method: method,
                    commit_title: message.subject,
                    commit_message: message.body,
                });
                return data.merged ? "merged" : "policy-blocked";
            } catch (error) {
                if (httpStatus(error) === 409) return "head-moved";
                if (httpStatus(error) === 405) return "policy-blocked";
                throw error;
            }
        },
        enableAutoMerge: async (repository, pr, headSha, message) => {
            const method = await mergeMethod(repository);
            if (method === undefined) return false;
            try {
                await session.client().graphql(
                    `mutation($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!, $title: String!, $body: String!) {
                    enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$head,mergeMethod:$method,commitHeadline:$title,commitBody:$body}) { pullRequest { autoMergeRequest { enabledAt } } }
                }`,
                    {
                        id: pr.nodeId,
                        head: headSha,
                        method: method.toUpperCase(),
                        title: message.subject,
                        body: message.body ?? "",
                    },
                );
                return true;
            } catch (error) {
                if (
                    /auto.?merge (?:is not (?:allowed|enabled)|cannot be enabled)|pull request is in clean status/i.test(
                        errorMessage(error),
                    )
                )
                    return false;
                throw error;
            }
        },
    };
    const guarded =
        <Args extends unknown[], Result>(
            operation: (...args: Args) => Promise<Result>,
        ) =>
        async (...args: Args): Promise<Result> => {
            try {
                return await operation(...args);
            } catch (cause) {
                throw new GitHubDeliveryError({
                    message: `GitHub delivery failed: ${errorMessage(cause)}`,
                    cause,
                });
            }
        };
    return {
        read: guarded(service.read),
        requiredChecks: guarded(service.requiredChecks),
        merge: guarded(service.merge),
        enableAutoMerge: guarded(service.enableAutoMerge),
    };
};