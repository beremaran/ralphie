import type {
    Counter,
    IssueView,
    RunProjection,
    SessionView,
} from "../projection/run.ts";
import type { Usage } from "../projection/transcript.ts";

/**
 * What the transcript pane shows for an issue, derived from the run
 * projection. Pure: no clock, no network, no DOM.
 */

export type SessionGroup = {
    /** The implementation attempt the sessions started in; 0 before the first. */
    readonly attempt: number;
    readonly label: string;
    readonly sessions: ReadonlyArray<SessionView>;
};

const sessionsOf = (run: RunProjection, issue: IssueView): SessionView[] =>
    issue.sessionIds.flatMap((id) => {
        const session = run.sessions[id];
        return session === undefined ? [] : [session];
    });

/** The issue's sessions grouped by attempt, groups and sessions in start order. */
export const sessionGroups = (
    run: RunProjection,
    issue: IssueView,
): ReadonlyArray<SessionGroup> => {
    const groups = new Map<number, SessionView[]>();
    for (const session of sessionsOf(run, issue))
        groups.set(session.attempt, [
            ...(groups.get(session.attempt) ?? []),
            session,
        ]);
    return [...groups].map(([attempt, sessions]) => ({
        attempt,
        label: attempt === 0 ? "Before implementation" : `Attempt ${attempt}`,
        sessions,
    }));
};

/** The working session (the latest, if several), else the latest session. */
export const defaultSessionId = (
    run: RunProjection,
    issue: IssueView,
): string | undefined => {
    const sessions = sessionsOf(run, issue);
    const working = sessions.filter((session) => session.working);
    return (working.at(-1) ?? sessions.at(-1))?.id;
};

/** `harness/model`, or the harness alone when the model is unknown. */
export const sessionModel = (session: SessionView): string =>
    session.model === undefined
        ? session.harness
        : `${session.harness}/${session.model}`;

const NUMBER = new Intl.NumberFormat("en-US");

/** Summed tokens, and cost when reported; absent when nothing was reported. */
export const usageLabel = (usage: Usage): string | undefined => {
    const tokens =
        usage.inputTokens +
        usage.outputTokens +
        usage.cacheReadTokens +
        usage.cacheWriteTokens;
    if (tokens === 0 && usage.costUsd === undefined) return undefined;
    const label = `${NUMBER.format(tokens)} tokens`;
    return usage.costUsd === undefined
        ? label
        : `${label} · $${usage.costUsd.toFixed(2)}`;
};

const counterLabel = (name: string, counter: Counter): string =>
    counter.max === undefined
        ? `${name} ${counter.current}`
        : `${name} ${counter.current}/${counter.max}`;

/** `attempt k/n · round r/m`, leaving out what has not begun. */
export const progressLabel = (issue: IssueView): string | undefined => {
    const parts = [
        ...(issue.attempt === undefined
            ? []
            : [counterLabel("attempt", issue.attempt)]),
        ...(issue.round === undefined
            ? []
            : [counterLabel("round", issue.round)]),
    ];
    return parts.length === 0 ? undefined : parts.join(" · ");
};

/**
 * Where the hand-off comment lives: the exact comment when its publish record
 * reported one, else the issue's thread, on the pull request's host when one
 * is known.
 */
export const handOffCommentUrl = (
    run: RunProjection,
    issue: IssueView,
): string | undefined => {
    if (issue.handOff === undefined || run.repository === undefined)
        return undefined;
    const origin =
        issue.pullRequest === undefined
            ? "https://github.com"
            : new URL(issue.pullRequest.url).origin;
    const thread = `${origin}/${run.repository}/issues/${issue.number}`;
    return issue.handOff.commentId === undefined
        ? thread
        : `${thread}#issuecomment-${issue.handOff.commentId}`;
};

export type SettingsRow = {
    /** A dotted settings key, such as `roles.implementer` or `reviewRounds`. */
    readonly key: string;
    /** The run-start value, when the records name it. */
    readonly value?: string;
    /** True when the key differs from run start for this issue. */
    readonly changed: boolean;
};

const covers = (key: string, changed: string): boolean =>
    changed === key || changed.startsWith(`${key}.`);

/**
 * The issue's settings as the records know them: the run-start role
 * assignments, then any other key that differs from run start.
 */
export const settingsRows = (
    run: RunProjection,
    issue: IssueView,
): ReadonlyArray<SettingsRow> => {
    const changed = issue.settingsChanged ?? [];
    const roles = Object.entries(run.roles).map(([role, assignment]) => {
        const key = `roles.${role}`;
        const model =
            assignment.model === undefined
                ? assignment.harness
                : `${assignment.harness}/${assignment.model}`;
        return {
            key,
            value:
                assignment.effort === undefined
                    ? model
                    : `${model} · ${assignment.effort}`,
            changed: changed.some((name) => covers(key, name)),
        };
    });
    const others = changed
        .filter((name) => !roles.some((row) => covers(row.key, name)))
        .map((key) => ({ key, changed: true }));
    return [...roles, ...others];
};