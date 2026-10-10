import { describe, expect, test } from "bun:test";
import type { Octokit } from "octokit";

import { makeGitHubIssueRelationshipService } from "../../src/github/adapters/issue-relationships.ts";

const REPOSITORY = "owner/repository";

const record = (number: number, id = number * 10) => ({
    id,
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/owner/repository/issues/${number}`,
    body: null,
    labels: [],
    state: "open",
    updated_at: "2026-01-01T00:00:00Z",
    comments: 0,
});

type Handler = (parameters: Record<string, unknown>) => unknown;

/**
 * A fake Octokit keyed by route. Handlers may return data, throw, or be
 * absent (an unexpected request fails the test). Paginated routes serve the
 * handler's array split into pages of `pageSize`.
 */
const fakeClient = (
    routes: Record<string, Handler>,
    options: { readonly pageSize?: number } = {},
) => {
    const requests: Array<{
        readonly route: string;
        readonly parameters: Record<string, unknown>;
    }> = [];
    const call = (route: string, parameters: Record<string, unknown>) => {
        requests.push({ route, parameters });
        const handler = routes[route];
        if (handler === undefined) throw new Error(`Unexpected ${route}`);
        return handler(parameters);
    };
    const client = {
        rest: {
            issues: {
                get: async (parameters: Record<string, unknown>) => ({
                    data: await call("issues.get", parameters),
                }),
            },
        },
        request: async (
            route: string,
            parameters: Record<string, unknown>,
        ) => ({
            data: await call(route, parameters),
        }),
        paginate: async (
            route: string,
            parameters: Record<string, unknown>,
        ) => {
            const all = (await call(route, parameters)) as unknown[];
            const size = options.pageSize ?? all.length;
            const collected: unknown[] = [];
            for (let index = 0; index < all.length; index += size) {
                collected.push(...all.slice(index, index + size));
            }
            return collected;
        },
    } as unknown as Octokit;
    const service = makeGitHubIssueRelationshipService({
        client: () => client,
    });
    return { service, requests };
};

const SUB_ISSUES = "GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues";
const BLOCKED_BY =
    "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by";
describe("GitHub issue relationships", () => {
    test("listSubIssues follows every page", async () => {
        const { service, requests } = fakeClient(
            { [SUB_ISSUES]: () => [record(2), record(3), record(4)] },
            { pageSize: 2 },
        );
        const children = await service.listSubIssues(REPOSITORY, 1);
        expect(children.map(({ number }) => number)).toEqual([2, 3, 4]);
        expect(requests[0]?.parameters).toMatchObject({ per_page: 100 });
    });

    test("listBlockedBy follows every page", async () => {
        const { service } = fakeClient(
            { [BLOCKED_BY]: () => [record(2), record(3), record(4)] },
            { pageSize: 1 },
        );
        const blockers = await service.listBlockedBy(REPOSITORY, 1);
        expect(blockers.map(({ number }) => number)).toEqual([2, 3, 4]);
    });

    test("listBlockedBy preserves cross-repository identity and closed blocker states", async () => {
        const { service } = fakeClient({
            [BLOCKED_BY]: () => [
                record(2),
                {
                    ...record(2, 222),
                    html_url: "https://github.com/other/repo/issues/2",
                },
                { ...record(3), state: "closed", state_reason: "not_planned" },
            ],
        });
        const blockers = await service.listBlockedBy(REPOSITORY, 1);
        expect(blockers.map(({ url, state }) => ({ url, state }))).toEqual([
            {
                url: "https://github.com/owner/repository/issues/2",
                state: "open",
            },
            { url: "https://github.com/other/repo/issues/2", state: "open" },
            {
                url: "https://github.com/owner/repository/issues/3",
                state: "closed",
            },
        ]);
    });
});