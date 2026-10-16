import type { GitHubRepositoryService } from "../ports.ts";
import { parseRepositorySlug } from "../repository.ts";
import type { GitHubSession } from "./session.ts";

export const makeGitHubRepositoryService = (
    session: GitHubSession,
): GitHubRepositoryService => ({
    resolve: async (repository) => {
        const { owner, name } = parseRepositorySlug(repository);
        const response = await session
            .client()
            .rest.repos.get({ owner, repo: name });
        return parseRepositorySlug(response.data.full_name).slug;
    },
});