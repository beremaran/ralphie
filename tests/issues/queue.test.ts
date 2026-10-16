import { describe, expect, test } from "bun:test";
import {
    createIssueQueue,
    toQueuedIssues,
} from "../../src/issues/domain/queue.ts";
import type { GitHubIssue } from "../../src/github/domain.ts";

const issue = (number: number): GitHubIssue => ({
    number,
    title: `Issue ${number}`,
    url: `https://github.com/owner/repo/issues/${number}`,
    body: "",
    labels: [],
    state: "open",
    updatedAt: "2026-08-28T00:00:00.000Z",
    comments: [],
    commentCount: 0,
    commentVersion: "2026-08-28T00:00:00.000Z",
});

const pendingNumbers = (queue: ReturnType<typeof createIssueQueue>): number[] =>
    queue.snapshot().pending.map(({ issue }) => issue.number);

describe("issue queue deferral", () => {
    test("a deferred issue keeps its discovery position among the pending issues", () => {
        const queue = createIssueQueue(
            toQueuedIssues([issue(1), issue(2), issue(3)]),
        );
        const first = queue.next();
        expect(first?.number).toBe(1);
        queue.defer(issue(1), "Blocked by open issue #9.");
        expect(pendingNumbers(queue)).toEqual([1, 2, 3]);
        expect(queue.processedCount()).toBe(0);
        expect(queue.next()?.number).toBe(2);
    });

    test("a deferred issue whose blockers close is taken before later issues", () => {
        const queue = createIssueQueue(
            toQueuedIssues([issue(1), issue(2), issue(3)]),
        );
        queue.next();
        queue.defer(issue(1), "Blocked by open issue #9.");
        queue.next();
        queue.updateBlock(1, undefined);
        expect(queue.next()?.number).toBe(1);
        expect(queue.next()?.number).toBe(3);
    });
});