import { expect, test } from "bun:test";
import type { Octokit } from "octokit";
import { makeGitHubPullRequestService } from "../../src/github/adapters/pull-requests.ts";
import { withDisclaimer } from "../../src/issues/domain/hand-off.ts";

const harness = (
    draft = false,
    previous: ReadonlyArray<unknown> = [],
    contained = true,
) => {
    const calls: Array<{ operation: string; input: unknown }> = [];
    const client = {
        rest: {
            repos: {
                compareCommitsWithBasehead: async (input: unknown) => {
                    calls.push({ operation: "compare", input });
                    return {
                        data: { status: contained ? "ahead" : "diverged" },
                    };
                },
            },
            pulls: {
                list: async (input: unknown) => {
                    calls.push({ operation: "list", input });
                    return { data: previous };
                },
                create: async (input: unknown) => {
                    calls.push({ operation: "create", input });
                    return {
                        data: {
                            number: 12,
                            html_url: "https://github.com/owner/repo/pull/12",
                            node_id: "PR_12",
                        },
                    };
                },
                createReview: async (input: unknown) => {
                    calls.push({ operation: "review", input });
                },
                get: async (input: unknown) => {
                    calls.push({ operation: "get", input });
                    return {
                        data: {
                            draft,
                            merged: previous.length > 0,
                            merge_commit_sha: "merged",
                            base: { ref: "develop" },
                        },
                    };
                },
            },
        },
        graphql: async (_query: string, input: unknown) => {
            calls.push({ operation: "ready", input });
        },
    } as unknown as Octokit;
    return {
        calls,
        service: makeGitHubPullRequestService({ client: () => client }),
    };
};

const pr = {
    number: 12,
    url: "https://github.com/owner/repo/pull/12",
    nodeId: "PR_12",
};

test("opens an unlabelled draft against the configured base", async () => {
    const { service, calls } = harness();
    const body = withDisclaimer("Implement parser flags.\n\nCloses #42");
    expect(
        await service.openDraft({
            repository: "owner/repo",
            branch: "ralphie/issue-42",
            base: "develop",
            title: "Support parser flags",
            body,
        }),
    ).toEqual(pr);
    expect(calls).toEqual([
        {
            operation: "create",
            input: {
                owner: "owner",
                repo: "repo",
                head: "ralphie/issue-42",
                base: "develop",
                title: "Support parser flags",
                body,
                draft: true,
            },
        },
    ]);
});

test("posts exactly one COMMENT review containing both axes and located findings", async () => {
    const { service, calls } = harness();
    const body = withDisclaimer(
        "round 2: changes requested\n\nStandards: naming. Spec: missing flags.",
    );
    const comments = [
        {
            path: "src/options.ts",
            line: 8,
            side: "LEFT" as const,
            body: withDisclaimer("[blocking] Missing flags."),
        },
        {
            path: "src/parser.ts",
            line: 3,
            side: "RIGHT" as const,
            body: withDisclaimer("[non-blocking] Simplify this helper."),
        },
    ];
    await service.review({
        repository: "owner/repo",
        pullRequest: pr,
        commitSha: "abc123",
        body,
        comments,
    });
    expect(calls).toEqual([
        {
            operation: "review",
            input: {
                owner: "owner",
                repo: "repo",
                pull_number: 12,
                commit_id: "abc123",
                event: "COMMENT",
                body,
                comments,
            },
        },
    ]);
});

test("marks ready and confirms the draft state by reading the PR", async () => {
    const { service, calls } = harness();
    await service.ready("owner/repo", pr);
    expect(calls).toEqual([
        { operation: "ready", input: { id: "PR_12" } },
        {
            operation: "get",
            input: { owner: "owner", repo: "repo", pull_number: 12 },
        },
    ]);
    await expect(harness(true).service.ready("owner/repo", pr)).rejects.toThrow(
        "still a draft",
    );
});
test("finds a delivery pull request by exact owner branch and re-reads its merge state", async () => {
    const { service, calls } = harness(false, [
        {
            number: 12,
            html_url: pr.url,
            node_id: "PR_12",
            state: "closed",
            merged_at: "2026-10-01",
            draft: false,
            head: { sha: "abc" },
        },
    ]);
    expect(
        await service.lookupByBranch("owner/repo", "ralphie/issue-42"),
    ).toEqual({ ...pr, state: "merged", draft: false, headSha: "abc" });
    expect(calls[0]).toEqual({
        operation: "list",
        input: {
            owner: "owner",
            repo: "repo",
            head: "owner:ralphie/issue-42",
            state: "all",
            sort: "created",
            direction: "desc",
            per_page: 1,
        },
    });
});

test("an earlier merged PR cannot close its issue without base containment", async () => {
    const { service } = harness(
        false,
        [
            {
                number: 12,
                html_url: pr.url,
                node_id: pr.nodeId,
                state: "closed",
                merged_at: "2026-10-01",
                draft: false,
                head: { sha: "abc" },
            },
        ],
        false,
    );
    await expect(
        service.lookupByBranch("owner/repo", "ralphie/issue-42"),
    ).rejects.toThrow("not confirmed");
});

test("prior merge confirmation uses the configured base after external PR retargeting", async () => {
    const { service, calls } = harness(false, [
        {
            number: 12,
            html_url: pr.url,
            node_id: pr.nodeId,
            state: "closed",
            merged_at: "2026-10-01",
            draft: false,
            head: { sha: "abc" },
        },
    ]);
    await service.lookupByBranch("owner/repo", "ralphie/issue-42", "release");
    expect(
        calls.find((call) => call.operation === "compare")?.input,
    ).toMatchObject({ basehead: "merged...release" });
});
test("reviewPosted finds the review of this round and head by its marker", async () => {
    const marker = (round: number, commit: string) =>
        `<!-- ralphie:review round=${round} commit=${commit} -->`;
    const reviews = [
        {
            commit_id: "b".repeat(40),
            body: `text\n\n${marker(1, "b".repeat(40))}`,
        },
        { commit_id: "a".repeat(40), body: "a human review" },
    ];
    const client = {
        rest: { pulls: { listReviews: async () => ({ data: reviews }) } },
        paginate: async (_method: unknown, _input: unknown) => reviews,
    } as unknown as Octokit;
    const service = makeGitHubPullRequestService({ client: () => client });

    expect(
        await service.reviewPosted({
            repository: "owner/repo",
            pullRequest: pr,
            commitSha: "b".repeat(40),
            round: 1,
        }),
    ).toBe(true);
    expect(
        await service.reviewPosted({
            repository: "owner/repo",
            pullRequest: pr,
            commitSha: "b".repeat(40),
            round: 2,
        }),
    ).toBe(false);
    expect(
        await service.reviewPosted({
            repository: "owner/repo",
            pullRequest: pr,
            commitSha: "c".repeat(40),
            round: 1,
        }),
    ).toBe(false);
});