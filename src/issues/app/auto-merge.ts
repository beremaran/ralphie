import { GitRemoteSafetyError } from "../../git/ports.ts";
import type {
    GitHubMergeService,
    GitHubPullRequest,
} from "../../github/ports.ts";
import type { Clock } from "../../run/ports.ts";
import { throwIfAborted } from "../../shared/error.ts";
import type { CommitMessageDecision } from "../domain/decisions.ts";
import type { IntentRecorder } from "./github-intent.ts";

export type AutoMergeInput = {
    readonly repository: string;
    readonly pullRequest: GitHubPullRequest;
    readonly base: string;
    readonly headSha: string;
    readonly message: CommitMessageDecision;
    readonly signal?: AbortSignal;
    readonly syncBase: () => Promise<"current" | "staged" | "conflicted">;
    readonly publishBaseMerge: () => Promise<string>;
    /** Wraps each merge request in a write-ahead intent (ADR-0009). */
    readonly record?: IntentRecorder;
};
export type AutoMergeResult =
    | { readonly kind: "merged"; readonly commitSha: string }
    | { readonly kind: "awaiting" }
    | { readonly kind: "external" }
    | {
          readonly kind: "fix";
          readonly subject: string;
          readonly reason: string;
      };
type PollState = { head: string; confirming: boolean };
type PollResult = AutoMergeResult | "wait" | "continue";

/** Hold the issue's slot until checks and authoritative merge confirmation finish. */
export const makeAutoMergeService = (
    github: GitHubMergeService,
    clock: Clock,
) => {
    const wait = async (signal?: AbortSignal): Promise<void> => {
        await clock.sleep(5_000, signal);
    };
    const inspect = async (
        input: AutoMergeInput,
        state: PollState,
    ): Promise<PollResult> => {
        const status = await github.read(
            input.repository,
            input.pullRequest,
            input.base,
        );
        if (status.mergedSha !== undefined)
            return status.contained
                ? { kind: "merged", commitSha: status.mergedSha }
                : "wait";
        if (status.headSha !== state.head) return { kind: "external" };
        return state.confirming ? "wait" : "continue";
    };
    const merge = async (
        input: AutoMergeInput,
        state: PollState,
    ): Promise<PollResult> => {
        const record: IntentRecorder =
            input.record ?? ((_intent, mutate) => mutate());
        const result = await record(
            {
                kind: "pr-merge",
                pullRequest: input.pullRequest.number,
                headSha: state.head,
            },
            () =>
                github.merge(
                    input.repository,
                    input.pullRequest,
                    state.head,
                    input.message,
                ),
        );
        if (result === "head-moved") return { kind: "external" };
        if (result === "policy-blocked") {
            await record(
                {
                    kind: "pr-auto-merge",
                    pullRequest: input.pullRequest.number,
                    headSha: state.head,
                },
                () =>
                    github.enableAutoMerge(
                        input.repository,
                        input.pullRequest,
                        state.head,
                        input.message,
                    ),
            );
            return { kind: "awaiting" };
        }
        state.confirming = true;
        return "continue";
    };
    const synchronize = async (
        input: AutoMergeInput,
    ): Promise<
        Awaited<ReturnType<AutoMergeInput["syncBase"]>> | "external"
    > => {
        try {
            return await input.syncBase();
        } catch (error) {
            if (error instanceof GitRemoteSafetyError) return "external";
            throw error;
        }
    };
    const advance = async (
        input: AutoMergeInput,
        state: PollState,
    ): Promise<PollResult> => {
        const base = await synchronize(input);
        if (base === "external") return { kind: "external" };
        if (base === "conflicted")
            return {
                kind: "fix",
                subject: "Resolve base merge conflicts",
                reason: "Resolve the merge conflicts with the latest base branch. Preserve the merge; do not abort or rebase it.",
            };
        if (base === "staged") {
            state.head = await input.publishBaseMerge();
            return "continue";
        }
        const checks = await github.requiredChecks(
            input.repository,
            input.pullRequest,
            state.head,
            input.base,
        );
        if (checks.state === "failed")
            return {
                kind: "fix",
                subject: "Fix failing checks",
                reason: checks.failures.join("\n"),
            };
        if (checks.state === "pending") return "wait";
        return merge(input, state);
    };
    return {
        deliver: async (input: AutoMergeInput): Promise<AutoMergeResult> => {
            const state: PollState = { head: input.headSha, confirming: false };
            while (true) {
                throwIfAborted(input.signal, "Auto merge cancelled.");
                const inspected = await inspect(input, state);
                const result =
                    inspected === "continue"
                        ? await advance(input, state)
                        : inspected;
                if (typeof result !== "string") return result;
                if (result === "wait") await wait(input.signal);
            }
        },
    };
};