import type { GitHubPullRequestService } from "../ports.ts";
import { parseRepositorySlug } from "../repository.ts";
import type { GitHubSession } from "./session.ts";

export const makeGitHubPullRequestService = (
    session: GitHubSession,
): GitHubPullRequestService => {
    const parameters = (repository: string) => {
        const [owner, repo] = parseRepositorySlug(repository).slug.split("/");
        return { owner: owner!, repo: repo! };
    };
    return {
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