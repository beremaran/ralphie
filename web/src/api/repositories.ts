import { queryOptions } from "@tanstack/react-query";
import { requestJson } from "./client.ts";

/** One `repos/<owner>/<repo>.yaml` file as `GET /api/repositories` reports it. */
export type RepositoryDiagnostic = {
    readonly file?: string;
    readonly path?: string;
    readonly message: string;
    readonly line?: number;
    readonly column?: number;
};

export type TrackedRepository = {
    readonly repository: string;
    readonly file: string;
    readonly diagnostics: ReadonlyArray<RepositoryDiagnostic>;
};

type RepositoriesResponse = {
    readonly repositories: ReadonlyArray<TrackedRepository>;
};

/** Every tracked repository in the server's order. Owned by TanStack Query. */
export const repositoriesQuery = queryOptions({
    queryKey: ["repositories"],
    queryFn: async () =>
        (await requestJson<RepositoriesResponse>("/api/repositories"))
            .repositories,
});

/** Route params for `/repos/$owner/$repo` from an `owner/repo` slug. */
export const repositoryParams = (
    slug: string,
): { owner: string; repo: string } => {
    const [owner = "", repo = ""] = slug.split("/");
    return { owner, repo };
};