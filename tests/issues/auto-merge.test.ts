import { expect, test } from "bun:test";
import { makeAutoMergeService } from "../../src/issues/app/auto-merge.ts";
import type { GitHubMergeService } from "../../src/github/ports.ts";
const pr = {
    number: 12,
    nodeId: "PR_12",
    url: "https://github.com/owner/repo/pull/12",
};
const input = {
    repository: "owner/repo",
    pullRequest: pr,
    base: "develop",
    headSha: "candidate",
    message: { subject: "Implement parser" },
    syncBase: async () => "current" as const,
    publishBaseMerge: async () => "updated",
};

test("auto delivery confirms the merged commit is contained in the base", async () => {
    let merged = false;
    const service: GitHubMergeService = {
        read: async () => ({
            headSha: "candidate",
            mergedSha: merged ? "merged" : undefined,
            contained: merged,
        }),
        requiredChecks: async () => ({ state: "passed", failures: [] }),
        merge: async () => {
            merged = true;
            return "merged";
        },
        enableAutoMerge: async () => true,
    };
    const delivery = makeAutoMergeService(service, {
        now: () => new Date(0),
        sleep: async () => {},
    });
    expect(await delivery.deliver(input)).toEqual({
        kind: "merged",
        commitSha: "merged",
    });
});
const fakeMerge = (
    overrides: Partial<GitHubMergeService> = {},
): GitHubMergeService => ({
    read: async () => ({
        headSha: "candidate",
        mergedSha: undefined,
        contained: false,
    }),
    requiredChecks: async () => ({ state: "passed", failures: [] }),
    merge: async () => "policy-blocked",
    enableAutoMerge: async () => false,
    ...overrides,
});

test("waiting checks retain the slot and use the injected clock", async () => {
    let polls = 0;
    const waits: number[] = [];
    const github = fakeMerge({
        requiredChecks: async () => ({
            state: ++polls === 1 ? "pending" : "passed",
            failures: [],
        }),
    });
    expect(
        await makeAutoMergeService(github, {
            now: () => new Date(0),
            sleep: async (ms) => {
                waits.push(ms);
            },
        }).deliver(input),
    ).toEqual({ kind: "awaiting" });
    expect(waits).toEqual([5000]);
});

test("failed required checks request a bounded fixer round", async () => {
    const github = fakeMerge({
        requiredChecks: async () => ({
            state: "failed",
            failures: ["CI: FAILURE (https://checks/12)"],
        }),
    });
    expect(
        await makeAutoMergeService(github, {
            now: () => new Date(0),
            sleep: async () => {},
        }).deliver(input),
    ).toEqual({
        kind: "fix",
        subject: "Fix failing checks",
        reason: "CI: FAILURE (https://checks/12)",
    });
});

test("external delivery movement is never merged over", async () => {
    let merges = 0;
    const github = fakeMerge({
        read: async () => ({
            headSha: "someone-else",
            mergedSha: undefined,
            contained: false,
        }),
        merge: async () => {
            merges++;
            return "merged";
        },
    });
    expect(
        await makeAutoMergeService(github, {
            now: () => new Date(0),
            sleep: async () => {},
        }).deliver(input),
    ).toEqual({ kind: "external" });
    expect(merges).toBe(0);
});

test("a clean base merge publishes and checks its new head before merging", async () => {
    let head = "candidate";
    const checked: string[] = [];
    let syncs = 0;
    const github = fakeMerge({
        read: async () => ({
            headSha: head,
            mergedSha: undefined,
            contained: false,
        }),
        requiredChecks: async (_repo, _pr, sha) => {
            checked.push(sha);
            return { state: "passed", failures: [] };
        },
    });
    await makeAutoMergeService(github, {
        now: () => new Date(0),
        sleep: async () => {},
    }).deliver({
        ...input,
        syncBase: async () => (++syncs === 1 ? "staged" : "current"),
        publishBaseMerge: async () => {
            head = "merged-base";
            return head;
        },
    });
    expect(checked).toEqual(["merged-base"]);
});

test("base conflicts request a fixer with the merge left in progress", async () => {
    expect(
        await makeAutoMergeService(fakeMerge(), {
            now: () => new Date(0),
            sleep: async () => {},
        }).deliver({ ...input, syncBase: async () => "conflicted" }),
    ).toMatchObject({ kind: "fix", subject: "Resolve base merge conflicts" });
});

test("merge confirmation waits until the base contains the authoritative commit", async () => {
    let reads = 0;
    let waits = 0;
    const github = fakeMerge({
        read: async () => ({
            headSha: "candidate",
            mergedSha: "squashed",
            contained: ++reads === 2,
        }),
    });
    const result = await makeAutoMergeService(github, {
        now: () => new Date(0),
        sleep: async () => {
            waits++;
        },
    }).deliver(input);
    expect(result).toEqual({ kind: "merged", commitSha: "squashed" });
    expect(waits).toBe(1);
});

test("cancellation interrupts check polling", async () => {
    const controller = new AbortController();
    const github = fakeMerge({
        requiredChecks: async () => ({ state: "pending", failures: [] }),
    });
    await expect(
        makeAutoMergeService(github, {
            now: () => new Date(0),
            sleep: async () => {
                controller.abort();
            },
        }).deliver({ ...input, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
});
test("merge and auto-merge requests are recorded as intents before they are sent", async () => {
    const recorded: string[] = [];
    const github = fakeMerge({
        merge: async () => {
            recorded.push("sent:merge");
            return "policy-blocked";
        },
        enableAutoMerge: async () => {
            recorded.push("sent:auto-merge");
            return true;
        },
    });
    const delivery = makeAutoMergeService(github, {
        now: () => new Date(0),
        sleep: async () => {},
    });
    await delivery.deliver({
        ...input,
        record: async (intent, mutate) => {
            recorded.push(`intent:${intent.kind}`);
            return mutate();
        },
    });
    expect(recorded).toEqual([
        "intent:pr-merge",
        "sent:merge",
        "intent:pr-auto-merge",
        "sent:auto-merge",
    ]);
});