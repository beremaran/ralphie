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
/** Tracks a repository by writing its `repos/<owner>/<repo>.yaml`. Resolves GitHub's casing of the slug. */
export const trackRepository = async (slug: string): Promise<string> =>
    (
        await requestJson<{ readonly repository: string }>(
            "/api/repositories",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ repository: slug }),
            },
        )
    ).repository;

/** Stops tracking a repository by deleting its file. Run history and GitHub are left alone. */
export const untrackRepository = async (slug: string): Promise<void> => {
    const { owner, repo } = repositoryParams(slug);
    await requestJson<void>(
        `/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
        { method: "DELETE" },
    );
};