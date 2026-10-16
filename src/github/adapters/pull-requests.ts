import { GitHubDeliveryError } from "../ports.ts";
import { reviewMarker } from "../../issues/domain/github-intent.ts";
import type {
    GitHubDeliveryLookupService,
    GitHubPullRequestService,
} from "../ports.ts";
import { parseRepositorySlug } from "../repository.ts";
import type { GitHubSession } from "./session.ts";

export const makeGitHubPullRequestService = (
    session: GitHubSession,
): GitHubPullRequestService & GitHubDeliveryLookupService => {
    const parameters = (repository: string) => {
        const [owner, repo] = parseRepositorySlug(repository).slug.split("/");
        return { owner: owner!, repo: repo! };
    };
    const confirmPreviousMerge = async (
        repository: string,
        number: number,
        base?: string,
    ): Promise<void> => {
        const params = parameters(repository);
        const { data } = await session
            .client()
            .rest.pulls.get({ ...params, pull_number: number });
        if (!data.merged || !data.merge_commit_sha)
            throw new GitHubDeliveryError({
                message: "Earlier pull request merge is not confirmed.",
            });
        const comparison = await session
            .client()
            .rest.repos.compareCommitsWithBasehead({
                ...params,
                basehead: `${data.merge_commit_sha}...${base ?? data.base.ref}`,
            });
        if (!["ahead", "identical"].includes(comparison.data.status))
            throw new GitHubDeliveryError({
                message:
                    "Earlier pull request merge is not confirmed in its base.",
            });
    };
    return {
        lookupByBranch: async (repository, branch, base) => {
            const params = parameters(repository);
            const response = await session.client().rest.pulls.list({
                ...params,
                head: `${params.owner}:${branch}`,
                state: "all",
                sort: "created",
                direction: "desc",
                per_page: 1,
            });
            const previous = response.data[0];
            if (previous === undefined) return undefined;
            if (previous.merged_at)
                await confirmPreviousMerge(repository, previous.number, base);
            return {
                number: previous.number,
                url: previous.html_url,
                nodeId: previous.node_id,
                state: previous.merged_at
                    ? "merged"
                    : previous.state === "closed"
                      ? "closed"
                      : "open",
                draft: previous.draft ?? false,
                headSha: previous.head.sha,
            };
        },
        openDraft: async (input) => {
            const response = await session.client().rest.pulls.create({
                ...parameters(input.repository),
                head: input.branch,
                base: input.base,
                title: input.title,
                body: input.body,
                draft: true,
            });
            return {
                number: response.data.number,
                url: response.data.html_url,
                nodeId: response.data.node_id,
            };
        },
        review: async (input) => {
            await session.client().rest.pulls.createReview({
                ...parameters(input.repository),
                pull_number: input.pullRequest.number,
                commit_id: input.commitSha,
                event: "COMMENT",
                body: input.body,
                comments: [...input.comments],
            });
        },
        reviewPosted: async ({ repository, pullRequest, commitSha, round }) => {
            const params = parameters(repository);
            const marker = reviewMarker({ round, commitSha });
            const reviews = await session
                .client()
                .paginate(session.client().rest.pulls.listReviews, {
                    ...params,
                    pull_number: pullRequest.number,
                    per_page: 100,
                });
            return reviews.some(
                (review) =>
                    review.commit_id === commitSha &&
                    typeof review.body === "string" &&
                    review.body.includes(marker),
            );
        },
        ready: async (repository, pullRequest) => {
            await session
                .client()
                .graphql(
                    `mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }`,
                    { id: pullRequest.nodeId },
                );
            const response = await session.client().rest.pulls.get({
                ...parameters(repository),
                pull_number: pullRequest.number,
            });
            if (response.data.draft)
                throw new Error(
                    "Pull request is still a draft after marking it ready.",
                );
        },
    };
};