import { expect, test } from "bun:test";
import type { Octokit } from "octokit";
import { makeGitHubMergeService } from "../../src/github/adapters/auto-merge.ts";
const pr = {
    number: 12,
    nodeId: "PR_12",
    url: "https://github.com/owner/repo/pull/12",
};
test("missing required checks stay pending even when optional checks pass", async () => {
    const client = {
        rest: {
            repos: {
                getBranchRules: async () => ({
                    data: [
                        {
                            type: "required_status_checks",
                            parameters: {
                                required_status_checks: [
                                    { context: "CI", integration_id: 42 },
                                ],
                            },
                        },
                    ],
                }),
            },
        },
        paginate: async () => [
            {
                type: "required_status_checks",
                parameters: {
                    required_status_checks: [
                        { context: "CI", integration_id: 42 },
                    ],
                },
            },
        ],
        graphql: async () => ({
            repository: {
                pullRequest: {
                    baseRef: { branchProtectionRule: null },
                    commits: {
                        nodes: [
                            {
                                commit: {
                                    oid: "candidate",
                                    statusCheckRollup: {
                                        contexts: {
                                            nodes: [
                                                {
                                                    __typename: "CheckRun",
                                                    name: "Optional",
                                                    isRequired: false,
                                                    status: "COMPLETED",
                                                    conclusion: "SUCCESS",
                                                    checkSuite: {
                                                        app: { databaseId: 42 },
                                                    },
                                                },
                                            ],
                                            pageInfo: { hasNextPage: false },
                                        },
                                    },
                                },
                            },
                        ],
                    },
                },
            },
        }),
    } as unknown as Octokit;
    expect(
        await makeGitHubMergeService({ client: () => client }).requiredChecks(
            "owner/repo",
            pr,
            "candidate",
            "develop",
        ),
    ).toEqual({ state: "pending", failures: [] });
});
const mergeHarness = (
    options: { squash?: boolean; failure?: number; comparison?: string } = {},
) => {
    const calls: unknown[] = [];
    const client = {
        rest: {
            repos: {
                get: async () => ({
                    data: {
                        allow_squash_merge: options.squash ?? true,
                        allow_merge_commit: true,
                    },
                }),
                compareCommitsWithBasehead: async (input: unknown) => {
                    calls.push(input);
                    return { data: { status: options.comparison ?? "ahead" } };
                },
            },
            pulls: {
                merge: async (input: unknown) => {
                    calls.push(input);
                    if (options.failure)
                        throw Object.assign(new Error("GitHub refused"), {
                            status: options.failure,
                        });
                    return { data: { merged: true } };
                },
                get: async () => ({
                    data: {
                        merged: true,
                        merge_commit_sha: "squashed",
                        head: { sha: "candidate" },
                    },
                }),
            },
        },
        graphql: async (_query: string, input: unknown) => {
            calls.push(input);
        },
    } as unknown as Octokit;
    return { service: makeGitHubMergeService({ client: () => client }), calls };
};

test.each([true, false])(
    "merge selects an allowed method and pins the reviewed head (squash=%s)",
    async (squash) => {
        const { service, calls } = mergeHarness({ squash });
        expect(
            await service.merge("owner/repo", pr, "candidate", {
                subject: "Implement parser",
                body: "Why this changes.",
            }),
        ).toBe("merged");
        expect(calls[0]).toMatchObject({
            merge_method: squash ? "squash" : "merge",
            sha: "candidate",
            commit_title: "Implement parser",
            commit_message: "Why this changes.",
        });
    },
);

test.each([401, 403, 422, 429, 500])(
    "HTTP %s is environmental and never becomes a policy fallback",
    async (failure) => {
        await expect(
            mergeHarness({ failure }).service.merge(
                "owner/repo",
                pr,
                "candidate",
                { subject: "Implement parser" },
            ),
        ).rejects.toThrow("GitHub delivery failed");
    },
);

test("policy refusal and external movement have distinct outcomes", async () => {
    expect(
        await mergeHarness({ failure: 405 }).service.merge(
            "owner/repo",
            pr,
            "candidate",
            { subject: "Implement parser" },
        ),
    ).toBe("policy-blocked");
    expect(
        await mergeHarness({ failure: 409 }).service.merge(
            "owner/repo",
            pr,
            "candidate",
            { subject: "Implement parser" },
        ),
    ).toBe("head-moved");
});

test.each(["ahead", "identical", "behind", "diverged"])(
    "merge confirmation verifies base containment (%s)",
    async (comparison) => {
        const { service, calls } = mergeHarness({ comparison });
        expect(await service.read("owner/repo", pr, "develop")).toEqual({
            headSha: "candidate",
            mergedSha: "squashed",
            contained: comparison === "ahead" || comparison === "identical",
        });
        expect(calls[0]).toMatchObject({ basehead: "squashed...develop" });
    },
);

test("native auto-merge preserves the reviewed head and implementer message", async () => {
    const { service, calls } = mergeHarness();
    expect(
        await service.enableAutoMerge("owner/repo", pr, "candidate", {
            subject: "Implement parser",
            body: "Why.",
        }),
    ).toBe(true);
    expect(calls[0]).toMatchObject({
        id: "PR_12",
        head: "candidate",
        method: "SQUASH",
        title: "Implement parser",
        body: "Why.",
    });
});
const checkHarness = (
    nodes: ReadonlyArray<unknown>,
    required: ReadonlyArray<unknown> = [],
) => {
    const client = {
        rest: { repos: { getBranchRules: async () => ({ data: [] }) } },
        paginate: async () =>
            required.length
                ? [
                      {
                          type: "required_status_checks",
                          parameters: { required_status_checks: required },
                      },
                  ]
                : [],
        graphql: async () => ({
            repository: {
                pullRequest: {
                    baseRef: null,
                    commits: {
                        nodes: [
                            {
                                commit: {
                                    oid: "candidate",
                                    statusCheckRollup: {
                                        contexts: {
                                            nodes,
                                            pageInfo: { hasNextPage: false },
                                        },
                                    },
                                },
                            },
                        ],
                    },
                },
            },
        }),
    } as unknown as Octokit;
    return makeGitHubMergeService({ client: () => client });
};

test("optional red checks do not block a passing required check", async () => {
    const service = checkHarness([
        {
            __typename: "CheckRun",
            name: "CI",
            isRequired: true,
            status: "COMPLETED",
            conclusion: "SUCCESS",
        },
        {
            __typename: "CheckRun",
            name: "Experimental",
            isRequired: false,
            status: "COMPLETED",
            conclusion: "FAILURE",
        },
    ]);
    expect(
        await service.requiredChecks("owner/repo", pr, "candidate", "develop"),
    ).toEqual({ state: "passed", failures: [] });
});

test("a status from the wrong app cannot satisfy an app-bound requirement", async () => {
    const service = checkHarness(
        [
            {
                __typename: "CheckRun",
                name: "CI",
                isRequired: false,
                status: "COMPLETED",
                conclusion: "SUCCESS",
                checkSuite: { app: { databaseId: 7 } },
            },
        ],
        [{ context: "CI", integration_id: 42 }],
    );
    expect(
        await service.requiredChecks("owner/repo", pr, "candidate", "develop"),
    ).toEqual({ state: "pending", failures: [] });
});

test.each(["NEUTRAL", "SKIPPED"])(
    "GitHub-accepted required check conclusion %s passes",
    async (conclusion) => {
        const service = checkHarness([
            {
                __typename: "CheckRun",
                name: "CI",
                isRequired: true,
                status: "COMPLETED",
                conclusion,
            },
        ]);
        expect(
            (
                await service.requiredChecks(
                    "owner/repo",
                    pr,
                    "candidate",
                    "develop",
                )
            ).state,
        ).toBe("passed");
    },
);

test("legacy required status failures include their log URL", async () => {
    const service = checkHarness([
        {
            __typename: "StatusContext",
            context: "CI",
            isRequired: true,
            state: "FAILURE",
            targetUrl: "https://checks/42",
        },
    ]);
    expect(
        await service.requiredChecks("owner/repo", pr, "candidate", "develop"),
    ).toEqual({
        state: "failed",
        failures: ["CI: FAILURE (https://checks/42)"],
    });
});