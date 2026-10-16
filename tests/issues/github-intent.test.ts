import { describe, expect, test } from "bun:test";

import { makeIssueArtifactStore } from "../../src/issues/app/artifacts.ts";
import { IssueArtifactKind } from "../../src/issues/app/artifacts.ts";
import { performGitHubIntent } from "../../src/issues/app/github-intent.ts";
import type { GitHubIntent } from "../../src/issues/domain/github-intent.ts";

const intents: Array<[string, GitHubIntent]> = [
    ["PR open", { kind: "pr-open", branch: "ralphie/issue-42" }],
    [
        "review",
        {
            kind: "pr-review",
            pullRequest: 12,
            commitSha: "a".repeat(40),
            round: 1,
        },
    ],
    ["ready", { kind: "pr-ready", pullRequest: 12 }],
    ["merge", { kind: "pr-merge", pullRequest: 12, headSha: "a".repeat(40) }],
    [
        "auto-merge",
        { kind: "pr-auto-merge", pullRequest: 12, headSha: "a".repeat(40) },
    ],
    [
        "issue closure",
        { kind: "issue-close", issueNumber: 42, reason: "completed" },
    ],
    [
        "hand-off",
        { kind: "hand-off", issueNumber: 42, label: "ready-for-human" },
    ],
];

/**
 * A fake GitHub: `sent` counts requests that reached it, and `landed` says
 * whether the remote state now holds the mutation's effect.
 */
const remote = () => {
    const state = { sent: 0, landed: false };
    return state;
};

describe("write-ahead intents (ADR-0009)", () => {
    test("records the intent before the mutation and clears it once it returns", async () => {
        const artifacts = await makeIssueArtifactStore(42);
        let seenDuringMutation = false;
        const [, intent] = intents[0]!;

        await performGitHubIntent({
            artifacts,
            intent,
            mutate: async () => {
                seenDuringMutation = artifacts.has(
                    IssueArtifactKind.GitHubIntent,
                );
                return "done";
            },
        });

        expect(seenDuringMutation).toBe(true);
        expect(artifacts.has(IssueArtifactKind.GitHubIntent)).toBe(false);
    });

    for (const [name, intent] of intents) {
        test(`${name}: a crash before the request reaches GitHub sends it once more on resume`, async () => {
            const artifacts = await makeIssueArtifactStore(42);
            const github = remote();
            const send = async () => {
                github.sent += 1;
                github.landed = true;
            };
            // The crash: the intent was saved, then the process stopped before the request.
            await artifacts.beginGitHubIntent(intent);

            await performGitHubIntent({
                artifacts,
                intent,
                // Nothing landed remotely, so recovery finds nothing.
                recover: async () => undefined,
                mutate: send,
            });

            expect(github.sent).toBe(1);
            expect(artifacts.has(IssueArtifactKind.GitHubIntent)).toBe(false);
        });

        test(`${name}: a crash after GitHub applied the request does not send it again`, async () => {
            const artifacts = await makeIssueArtifactStore(42);
            const github = remote();
            // The first run applied the mutation, then crashed before clearing the intent.
            github.sent = 1;
            github.landed = true;
            await artifacts.beginGitHubIntent(intent);

            await performGitHubIntent({
                artifacts,
                intent,
                // Recovery reads the remote state and reports the mutation landed.
                recover: async () =>
                    github.landed ? { value: undefined } : undefined,
                mutate: async () => {
                    github.sent += 1;
                },
            });

            expect(github.sent).toBe(1);
            expect(artifacts.has(IssueArtifactKind.GitHubIntent)).toBe(false);
        });
    }

    test("recovery is asked even when the saved intent is a different one, and the new intent replaces it", async () => {
        const artifacts = await makeIssueArtifactStore(42);
        await artifacts.beginGitHubIntent({
            kind: "pr-ready",
            pullRequest: 99,
        });
        let consulted = false;
        let sent = 0;

        await performGitHubIntent({
            artifacts,
            intent: { kind: "pr-ready", pullRequest: 12 },
            recover: async () => {
                consulted = true;
                return undefined;
            },
            mutate: async () => {
                sent += 1;
                expect(
                    await artifacts.read(IssueArtifactKind.GitHubIntent),
                ).toEqual({ kind: "pr-ready", pullRequest: 12 });
            },
        });

        expect(consulted).toBe(true);
        expect(sent).toBe(1);
        expect(artifacts.has(IssueArtifactKind.GitHubIntent)).toBe(false);
    });

    test("a failed request leaves its intent saved for the next resume to reconcile", async () => {
        const artifacts = await makeIssueArtifactStore(42);
        const [, intent] = intents[1]!;

        await expect(
            performGitHubIntent({
                artifacts,
                intent,
                mutate: async () => {
                    throw new Error("network down");
                },
            }),
        ).rejects.toThrow("network down");

        expect(await artifacts.read(IssueArtifactKind.GitHubIntent)).toEqual(
            intent,
        );
    });
});