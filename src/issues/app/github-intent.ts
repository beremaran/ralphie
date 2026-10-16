import type { IssueArtifactStore } from "./artifacts.ts";
import { IssueArtifactKind } from "./artifacts.ts";
import type { GitHubIntent } from "../domain/github-intent.ts";

/**
 * Asks GitHub whether a mutation that was recorded but not confirmed already
 * landed. It returns the mutation's result when it did, so resume does not
 * repeat it, and undefined when the mutation has to be sent again.
 */
export type IntentRecovery<T> = () => Promise<
    { readonly value: T } | undefined
>;

/**
 * Runs one GitHub mutation under a write-ahead intent (ADR-0009).
 *
 * The intent is saved before `mutate` runs and cleared after it returns, so a
 * crash in between leaves the intent saved as the record of what was in
 * flight. When `recover` is given, it is asked first, whether or not an intent
 * was saved: a review, a ready mark or a draft can already have reached GitHub
 * from a run whose state was never saved (its round restarts on resume). A
 * landed mutation is returned, not sent again.
 */
export const performGitHubIntent = async <T>(input: {
    readonly artifacts: IssueArtifactStore;
    readonly intent: GitHubIntent;
    readonly mutate: () => Promise<T>;
    readonly recover?: IntentRecovery<T>;
    readonly signal?: AbortSignal;
}): Promise<T> => {
    const { artifacts, intent, signal } = input;
    if (input.recover !== undefined) {
        const landed = await input.recover();
        if (landed !== undefined) {
            if (artifacts.has(IssueArtifactKind.GitHubIntent))
                await artifacts.clearGitHubIntent(signal);
            return landed.value;
        }
    }
    await artifacts.beginGitHubIntent(intent, signal);
    const value = await input.mutate();
    await artifacts.clearGitHubIntent(signal);
    return value;
};

/** A recorder that wraps one mutation, for services that take it as a dependency. */
export type IntentRecorder = <T>(
    intent: GitHubIntent,
    mutate: () => Promise<T>,
) => Promise<T>;

export const intentRecorderFor =
    (artifacts: IssueArtifactStore, signal?: AbortSignal): IntentRecorder =>
    (intent, mutate) =>
        performGitHubIntent({
            artifacts,
            intent,
            mutate,
            ...(signal === undefined ? {} : { signal }),
        });