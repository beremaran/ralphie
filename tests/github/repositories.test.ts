import { expect, test } from "bun:test";
import type { Octokit } from "octokit";
import { makeGitHubRepositoryService } from "../../src/github/adapters/repositories.ts";

test("resolves repository casing from GitHub before tracking", async () => {
    const calls: unknown[] = [];
    const client = {
        rest: {
            repos: {
                get: async (input: unknown) => {
                    calls.push(input);
                    return { data: { full_name: "Owner/Repo" } };
                },
            },
        },
    } as unknown as Octokit;
    const service = makeGitHubRepositoryService({ client: () => client });
    expect(await service.resolve("owner/repo")).toBe("Owner/Repo");
    expect(calls).toEqual([{ owner: "owner", repo: "repo" }]);
});