import { describe, expect, test } from "bun:test";

import {
    IssueArtifactKind,
    type IssueArtifactStore,
    ISSUE_ARTIFACT_VERSION,
} from "../../src/issues/app/artifacts.ts";
import { ReviewVerdict } from "../../src/issues/domain/decisions.ts";
import type { ReviewAttempt } from "../../src/issues/app/recovery.ts";

export type ArtifactStoreHarness = {
    readonly name: string;
    readonly loadSaved?: (state: unknown) => Promise<{
        store: IssueArtifactStore;
        readSaved: () => Promise<unknown>;
        cleanup: () => Promise<void>;
    }>;
    readonly make: () => Promise<{
        readonly store: IssueArtifactStore;
        readonly cleanup: () => Promise<void>;
    }>;
};

const reviewFor = (attempt: number): ReviewAttempt => ({
    attempt,
    sessionID: `review-session-${attempt}`,
    decision: {
        verdict: ReviewVerdict.Approved,
        summary: `Review ${attempt} is approved.`,
        findings: [],
    },
});

/**
 * Shared behavioral contract for every `IssueArtifactStore` adapter.
 *
 * The in-memory and durable implementations run the same suite so the
 * application tests using the memory store exercise real store semantics.
 */
export const issueArtifactStoreContract = (
    harness: ArtifactStoreHarness,
): void => {
    describe(`${harness.name} artifact store contract`, () => {
        if (harness.loadSaved !== undefined) {
            const loadSaved = harness.loadSaved;
            test("drops retired decisions and decomposition artifacts while retaining other saved artifacts", async () => {
                const { store, readSaved, cleanup } = await loadSaved({
                    version: ISSUE_ARTIFACT_VERSION,
                    issueNumber: 42,
                    repository: "owner/repo",
                    artifacts: {
                        "preflight-decision": {
                            decision: { fitsOneSession: true },
                        },
                        "created-issue-numbers": { alpha: 51 },
                        "issue-breakdown-decision": { obsolete: true },
                        "created-issue-dependencies": { alpha: [52] },
                        "commit-message-decision": {
                            subject: "Keep implementation",
                        },
                    },
                });
                try {
                    expect(
                        await store.read(
                            IssueArtifactKind.CommitMessageDecision,
                        ),
                    ).toEqual({ subject: "Keep implementation" });
                    expect(await readSaved()).toEqual({
                        version: ISSUE_ARTIFACT_VERSION,
                        issueNumber: 42,
                        repository: "owner/repo",
                        artifacts: {
                            "commit-message-decision": {
                                subject: "Keep implementation",
                            },
                        },
                    });
                } finally {
                    await cleanup();
                }
            });
        }

        test("round-trips a written artifact", async () => {
            const { store, cleanup } = await harness.make();
            try {
                expect(store.has(IssueArtifactKind.CommitMessageDecision)).toBe(
                    false,
                );
                await store.write(IssueArtifactKind.CommitMessageDecision, {
                    subject: "Implement alpha",
                });
                expect(store.has(IssueArtifactKind.CommitMessageDecision)).toBe(
                    true,
                );
                expect(
                    await store.read(IssueArtifactKind.CommitMessageDecision),
                ).toEqual({ subject: "Implement alpha" });
            } finally {
                await cleanup();
            }
        });

        test("refuses to overwrite a produced artifact", async () => {
            const { store, cleanup } = await harness.make();
            try {
                await store.write(IssueArtifactKind.CommitMessageDecision, {
                    subject: "Implement alpha",
                });
                await expect(
                    store.write(IssueArtifactKind.CommitMessageDecision, {
                        subject: "Implement beta",
                    }),
                ).rejects.toThrow();
                expect(
                    await store.read(IssueArtifactKind.CommitMessageDecision),
                ).toEqual({ subject: "Implement alpha" });
            } finally {
                await cleanup();
            }
        });

        test("keeps appended reviews in order", async () => {
            const { store, cleanup } = await harness.make();
            try {
                await store.appendReview(reviewFor(1));
                await store.appendReview(reviewFor(2));
                expect(
                    await store.read(IssueArtifactKind.ReviewAttempts),
                ).toEqual([reviewFor(1), reviewFor(2)]);
            } finally {
                await cleanup();
            }
        });

        test("rejects an out-of-order review attempt", async () => {
            const { store, cleanup } = await harness.make();
            try {
                await expect(
                    store.appendReview(reviewFor(2)),
                ).rejects.toThrow();
                expect(store.has(IssueArtifactKind.ReviewAttempts)).toBe(false);
            } finally {
                await cleanup();
            }
        });
    });
};