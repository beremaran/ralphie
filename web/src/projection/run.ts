import type { HarnessRole, SessionEvent } from "../../../src/harness/ports.ts";
import type { ProgressEvent } from "../../../src/progress/ports.ts";
import {
    detailsOf,
    type IndexedRecord,
    isObject,
    isProgressEvent,
    isSessionRecord,
    queuedIssuesIn,
    type SessionEventRecord,
    stringsIn,
} from "./records.ts";
import {
    addUsage,
    foldTranscript,
    type TranscriptBlock,
    type Usage,
    zeroUsage,
} from "./transcript.ts";

/**
 * The browser's view of one run, projected from its `events.jsonl` records.
 * Pure and deterministic: every timestamp comes from a record, so the live
 * stream and a history replay of the same records give the same view.
 */

export type IssueState =
    | "queued"
    | "blocked"
    | "running"
    | "stalled"
    | "completed"
    | "awaiting-merge"
    | "hand-off"
    | "failed"
    | "deferred"
    | "skipped"
    | "interrupted";

/** `attempt k/n` or `round r/m`; `max` is absent when no record named it. */
export type Counter = { readonly current: number; readonly max?: number };

export type SessionView = {
    readonly id: string;
    readonly issue: number;
    readonly role: HarnessRole;
    readonly harness: string;
    /** The run-start assignment for the role; absent when unknown or changed since. */
    readonly model?: string;
    readonly effort?: string;
    readonly title?: string;
    /** The issue's implementation attempt when the session started; 0 before the first. */
    readonly attempt: number;
    /** The issue's review round when the session started, if one had begun. */
    readonly round?: number;
    readonly working: boolean;
    /** True once the session reported an error. */
    readonly failed: boolean;
    readonly startedAt?: string;
    readonly finishedAt?: string;
    readonly blocks: ReadonlyArray<TranscriptBlock>;
    readonly usage: Usage;
};

export type HandOffView = {
    /** The triage state the issue moved to: `needs-info` or `ready-for-human`. */
    readonly label: string;
    readonly reason: string;
    /** The hand-off comment's content. */
    readonly summary: string;
    readonly evidence: ReadonlyArray<string>;
    readonly questions: ReadonlyArray<string>;
    readonly at: string;
    /** The published comment's id, once the publish record reported one. */
    readonly commentId?: number;
};

export type StallView = {
    /** Absent for a `config` stall, which holds the whole run. */
    readonly issue?: number;
    readonly fault: string;
    readonly message: string;
    readonly at: string;
};

export type IssueView = {
    readonly number: number;
    readonly title: string;
    readonly state: IssueState;
    /** Open blockers named by the record that held the issue back, in order. */
    readonly blockers: ReadonlyArray<number>;
    /** True while one of its sessions works. */
    readonly working: boolean;
    readonly attempt?: Counter;
    readonly round?: Counter;
    readonly pullRequest?: { readonly number?: number; readonly url: string };
    readonly handOff?: HandOffView;
    /** The record message that settled the issue, or held it back. */
    readonly outcome?: string;
    readonly startedAt?: string;
    readonly finishedAt?: string;
    readonly sessionIds: ReadonlyArray<string>;
    readonly usage: Usage;
    /**
     * Settings keys that differ from run start when the issue started (the
     * union of the per-start diffs before it); absent until it starts.
     */
    readonly settingsChanged?: ReadonlyArray<string>;
};

type RoleAssignment = {
    readonly harness: string;
    readonly model?: string;
    readonly effort?: string;
};

export type RunProjection = {
    readonly runId?: string;
    readonly repository?: string;
    readonly branch?: string;
    readonly status: "running" | "succeeded" | "failed";
    readonly startedAt?: string;
    readonly endedAt?: string;
    /** The latest record timestamp. */
    readonly updatedAt?: string;
    /** The message of the record that ended the run. */
    readonly outcome?: string;
    /** The latest step the run reported for itself, before any issue is known. */
    readonly activity?: string;
    readonly roles: Readonly<Record<string, RoleAssignment>>;
    readonly issues: Readonly<Record<number, IssueView>>;
    /** Issue numbers in the order the run first named them. */
    readonly issueOrder: ReadonlyArray<number>;
    readonly sessions: Readonly<Record<string, SessionView>>;
    readonly usage: Usage;
    /** Stalls in progress, keyed by issue number or `config`. */
    readonly stalls: Readonly<Record<string, StallView>>;
    /** Every settings key reported changed since run start. */
    readonly settingsChanged: ReadonlyArray<string>;
    /** The last record index applied; -1 before any. */
    readonly lastIndex: number;
};

export const emptyProjection = (): RunProjection => ({
    status: "running",
    roles: {},
    issues: {},
    issueOrder: [],
    sessions: {},
    usage: zeroUsage,
    stalls: {},
    settingsChanged: [],
    lastIndex: -1,
});

const SETTLED: ReadonlyArray<IssueState> = [
    "completed",
    "awaiting-merge",
    "hand-off",
    "failed",
    "deferred",
    "skipped",
    "interrupted",
];

// --- issues -----------------------------------------------------------------

const newIssue = (number: number, title: string): IssueView => ({
    number,
    title,
    state: "queued",
    blockers: [],
    working: false,
    sessionIds: [],
    usage: zeroUsage,
});

const withIssue = (
    run: RunProjection,
    number: number,
    title: string | undefined,
): RunProjection => {
    const existing = run.issues[number];
    if (existing !== undefined)
        return title === undefined || title === "" || existing.title === title
            ? run
            : {
                  ...run,
                  issues: { ...run.issues, [number]: { ...existing, title } },
              };
    return {
        ...run,
        issues: { ...run.issues, [number]: newIssue(number, title ?? "") },
        issueOrder: [...run.issueOrder, number],
    };
};

const updateIssue = (
    run: RunProjection,
    number: number,
    update: (issue: IssueView) => IssueView,
): RunProjection => {
    const ensured = withIssue(run, number, undefined);
    return {
        ...ensured,
        issues: {
            ...ensured.issues,
            [number]: update(ensured.issues[number]!),
        },
    };
};

const OUTCOMES: ReadonlyArray<readonly [RegExp, IssueState]> = [
    [/^Issue #\d+ awaiting merge/, "awaiting-merge"],
    [/^Issue #\d+ (?:implemented|was already resolved)/, "completed"],
    [/^Issue #\d+ handed off/, "hand-off"],
    [/^Issue #\d+ failed/, "failed"],
    [/^Issue #\d+ deferred/, "deferred"],
    [/^Issue #\d+ skipped/, "skipped"],
    [/^Issue #\d+ interrupted/, "interrupted"],
];

const outcomeState = (message: string): IssueState =>
    OUTCOMES.find(([pattern]) => pattern.test(message))?.[1] ?? "completed";

const PULL_REQUEST = /https:\/\/[^\s]+\/pull\/(\d+)/;

const pullRequestIn = (
    message: string,
): IssueView["pullRequest"] | undefined => {
    const match = PULL_REQUEST.exec(message);
    return match === null
        ? undefined
        : { number: Number(match[1]), url: match[0] };
};

const settle = (
    issue: IssueView,
    state: IssueState,
    event: ProgressEvent,
): IssueView => ({
    ...issue,
    state,
    outcome: event.message,
    finishedAt: event.timestamp,
});

const blockersIn = (message: string): number[] =>
    [...message.matchAll(/#(\d+)/g)].map((match) => Number(match[1]));

const applyQueueSkip = (issue: IssueView, event: ProgressEvent): IssueView =>
    event.message.startsWith("Blocked by")
        ? {
              ...settle(issue, "blocked", event),
              blockers: blockersIn(event.message),
          }
        : settle(issue, "skipped", event);

const applyQueue = (
    run: RunProjection,
    event: ProgressEvent,
): RunProjection => {
    const details = detailsOf(event);
    if (Array.isArray(details.issues))
        return queuedIssuesIn(details.issues).reduce(
            (next, { number, title }) => withIssue(next, number, title),
            run,
        );
    if (Array.isArray(details.changed) && event.issue !== undefined) {
        const changed = [
            ...new Set([...run.settingsChanged, ...stringsIn(details.changed)]),
        ].sort();
        return updateIssue(
            { ...run, settingsChanged: changed },
            event.issue.number,
            (issue) => ({
                ...issue,
                settingsChanged: changed,
            }),
        );
    }
    if (event.status === "skipped" && event.issue !== undefined)
        return updateIssue(run, event.issue.number, (issue) =>
            applyQueueSkip(issue, event),
        );
    return run;
};

const startIssue = (
    run: RunProjection,
    issue: IssueView,
    event: ProgressEvent,
): IssueView => ({
    ...issue,
    state: "running",
    startedAt: issue.startedAt ?? event.timestamp,
    settingsChanged: issue.settingsChanged ?? run.settingsChanged,
});

const applyExecution = (
    run: RunProjection,
    number: number,
    event: ProgressEvent,
): RunProjection =>
    updateIssue(run, number, (issue) => {
        if (event.status === "started") return startIssue(run, issue, event);
        if (event.status === "failed") return settle(issue, "failed", event);
        if (event.status !== "succeeded") return issue;
        const state = outcomeState(event.message);
        // The hand-off record already holds the richer outcome.
        return state === "hand-off" && issue.handOff !== undefined
            ? { ...issue, state, finishedAt: event.timestamp }
            : settle(issue, state, event);
    });

const applyHandOff = (
    run: RunProjection,
    number: number,
    event: ProgressEvent,
): RunProjection => {
    const details = detailsOf(event);
    const commentId =
        typeof details.commentId === "number" ? details.commentId : undefined;
    if (event.status !== "hand-off") {
        // The publish record that reports the posted comment follows the hand-off record.
        if (commentId === undefined) return run;
        return updateIssue(run, number, (issue) =>
            issue.handOff === undefined
                ? issue
                : { ...issue, handOff: { ...issue.handOff, commentId } },
        );
    }
    const handOff: HandOffView = {
        label: /handed off to ([\w-]+)/.exec(event.message)?.[1] ?? "",
        reason: typeof details.reason === "string" ? details.reason : "",
        summary: typeof details.summary === "string" ? details.summary : "",
        evidence: stringsIn(details.evidence),
        questions: stringsIn(details.questions),
        at: event.timestamp,
        ...(commentId === undefined ? {} : { commentId }),
    };
    return updateIssue(run, number, (issue) => ({
        ...settle(issue, "hand-off", event),
        handOff,
    }));
};

const ROUND_STAGES: ReadonlyArray<string> = ["commit", "review", "review-fix"];

const counterOf = (event: ProgressEvent): Counter | undefined =>
    event.attempt === undefined
        ? undefined
        : {
              current: event.attempt,
              ...(event.maxAttempts === undefined
                  ? {}
                  : { max: event.maxAttempts }),
          };

/** Attempt, round and pull request carried by any issue record. */
const applyIssueContext = (
    issue: IssueView,
    event: ProgressEvent,
): IssueView => {
    const counter = counterOf(event);
    const pullRequest = pullRequestIn(event.message);
    let next = pullRequest === undefined ? issue : { ...issue, pullRequest };
    if (counter === undefined) return next;
    if (event.stage === "implementation") {
        const { round: _round, ...rest } = next;
        next =
            next.attempt?.current === counter.current
                ? next
                : { ...rest, attempt: counter };
    } else if (ROUND_STAGES.includes(event.stage)) {
        next = { ...next, round: counter };
    }
    return next;
};

// --- stalls -----------------------------------------------------------------

const stallKey = (issue: number | undefined): string =>
    issue === undefined ? "config" : String(issue);

const withoutKey = <T>(
    record: Readonly<Record<string, T>>,
    key: string,
): Record<string, T> => {
    const { [key]: _removed, ...rest } = record;
    return rest;
};

const stallState = (
    status: ProgressEvent["status"],
    state: IssueState,
): IssueState => {
    if (status === "started") return "stalled";
    if (status === "info") return "interrupted";
    return state === "stalled" ? "running" : state;
};

const applyStall = (
    run: RunProjection,
    event: ProgressEvent,
): RunProjection => {
    const details = detailsOf(event);
    const issue =
        typeof details.issueNumber === "number"
            ? details.issueNumber
            : undefined;
    const key = stallKey(issue);
    const stalls =
        event.status === "started"
            ? {
                  ...run.stalls,
                  [key]: {
                      ...(issue === undefined ? {} : { issue }),
                      fault:
                          typeof details.fault === "string"
                              ? details.fault
                              : "unknown",
                      message: event.message,
                      at: event.timestamp,
                  },
              }
            : withoutKey(run.stalls, key);
    const next = { ...run, stalls };
    return issue === undefined
        ? next
        : updateIssue(next, issue, (view) => ({
              ...view,
              state: stallState(event.status, view.state),
          }));
};

// --- run --------------------------------------------------------------------

const rolesIn = (value: unknown): Record<string, RoleAssignment> => {
    if (!isObject(value)) return {};
    const roles: Record<string, RoleAssignment> = {};
    for (const [role, assignment] of Object.entries(value)) {
        if (!isObject(assignment) || typeof assignment.harness !== "string")
            continue;
        roles[role] = {
            harness: assignment.harness,
            ...(typeof assignment.model === "string"
                ? { model: assignment.model }
                : {}),
            ...(typeof assignment.effort === "string"
                ? { effort: assignment.effort }
                : {}),
        };
    }
    return roles;
};

const startRun = (run: RunProjection, event: ProgressEvent): RunProjection => {
    const details = detailsOf(event);
    return {
        ...run,
        runId: event.runId,
        startedAt: run.startedAt ?? event.timestamp,
        roles: rolesIn(details.roles),
        ...(typeof details.repository === "string"
            ? { repository: details.repository }
            : {}),
        ...(typeof details.branch === "string"
            ? { branch: details.branch }
            : {}),
    };
};

const stopWorking = (run: RunProjection): RunProjection => ({
    ...run,
    stalls: {},
    sessions: Object.fromEntries(
        Object.entries(run.sessions).map(([id, session]) => [
            id,
            session.working ? { ...session, working: false } : session,
        ]),
    ),
    issues: Object.fromEntries(
        Object.entries(run.issues).map(([number, issue]) => [
            number,
            issue.state === "running" || issue.state === "stalled"
                ? { ...issue, state: "interrupted", working: false }
                : { ...issue, working: false },
        ]),
    ),
});

const endRun = (run: RunProjection, event: ProgressEvent): RunProjection => ({
    ...stopWorking(run),
    status: event.status === "failed" ? "failed" : "succeeded",
    endedAt: event.timestamp,
    outcome: event.message,
});

const applyRunStage = (
    run: RunProjection,
    event: ProgressEvent,
): RunProjection => {
    if (event.status === "info") return startRun(run, event);
    if (event.status === "succeeded" || event.status === "failed")
        return endRun(run, event);
    return run;
};

const applyIssueStage = (
    run: RunProjection,
    event: ProgressEvent,
): RunProjection => {
    const issue = event.issue;
    if (issue === undefined) return run;
    const known = updateIssue(
        withIssue(run, issue.number, issue.title),
        issue.number,
        (view) => applyIssueContext(view, event),
    );
    if (event.stage === "issue-execution")
        return applyExecution(known, issue.number, event);
    if (event.stage === "hand-off")
        return applyHandOff(known, issue.number, event);
    return known;
};

/** The latest run-level started or info message, kept for the issue tree's empty state. */
const applyActivity = (
    run: RunProjection,
    event: ProgressEvent,
): RunProjection =>
    event.issue === undefined &&
    (event.status === "started" || event.status === "info")
        ? { ...run, activity: event.message }
        : run;

const applyProgress = (
    run: RunProjection,
    event: ProgressEvent,
): RunProjection => {
    const stamped = { ...run, updatedAt: event.timestamp };
    if (event.stage === "run") return applyRunStage(stamped, event);
    if (event.stage === "stall") return applyStall(stamped, event);
    const withActivity = applyActivity(stamped, event);
    if (event.stage === "issue-queue") return applyQueue(withActivity, event);
    return applyIssueStage(withActivity, event);
};

// --- sessions ---------------------------------------------------------------

/** The role's run-start assignment, unless the issue's settings changed it since. */
const assignmentFor = (
    run: RunProjection,
    issue: IssueView,
    record: SessionEventRecord,
): { model?: string; effort?: string } => {
    const assignment = run.roles[record.role];
    if (assignment === undefined || assignment.harness !== record.harness)
        return {};
    const changed = (issue.settingsChanged ?? []).some((key) =>
        key.startsWith(`roles.${record.role}`),
    );
    if (changed) return {};
    return {
        ...(assignment.model === undefined ? {} : { model: assignment.model }),
        ...(assignment.effort === undefined
            ? {}
            : { effort: assignment.effort }),
    };
};

const newSession = (
    run: RunProjection,
    issue: IssueView,
    record: SessionEventRecord,
): SessionView => ({
    id: record.sessionID,
    issue: record.issue,
    role: record.role,
    harness: record.harness,
    ...assignmentFor(run, issue, record),
    ...(record.title === undefined ? {} : { title: record.title }),
    attempt: issue.attempt?.current ?? 0,
    ...(issue.round === undefined ? {} : { round: issue.round.current }),
    working: false,
    failed: false,
    ...(run.updatedAt === undefined ? {} : { startedAt: run.updatedAt }),
    blocks: [],
    usage: zeroUsage,
});

const sessionStatus = (
    run: RunProjection,
    session: SessionView,
    event: SessionEvent,
): SessionView => {
    switch (event.type) {
        case "session_started":
            return { ...session, working: true };
        case "session_finished":
            return {
                ...session,
                working: false,
                ...(run.updatedAt === undefined
                    ? {}
                    : { finishedAt: run.updatedAt }),
            };
        case "error":
            return { ...session, failed: true };
        case "usage":
            return { ...session, usage: addUsage(session.usage, event) };
        default:
            return session;
    }
};

const applySession = (
    run: RunProjection,
    record: SessionEventRecord,
): RunProjection => {
    const known = withIssue(run, record.issue, undefined);
    const issue = known.issues[record.issue]!;
    const existing = known.sessions[record.sessionID];
    const base = existing ?? newSession(known, issue, record);
    const blocks = foldTranscript(base.id, base.blocks, record.event);
    const session = sessionStatus(known, { ...base, blocks }, record.event);
    const sessions = { ...known.sessions, [session.id]: session };
    const usage = (total: Usage): Usage =>
        record.event.type === "usage" ? addUsage(total, record.event) : total;
    const sessionIds =
        existing === undefined
            ? [...issue.sessionIds, session.id]
            : issue.sessionIds;
    const working = sessionIds.some((id) => sessions[id]?.working === true);
    return {
        ...known,
        sessions,
        usage: usage(known.usage),
        issues: {
            ...known.issues,
            [issue.number]: {
                ...issue,
                sessionIds,
                working,
                usage: usage(issue.usage),
                ...(working &&
                !SETTLED.includes(issue.state) &&
                issue.state !== "stalled"
                    ? { state: "running" as const }
                    : {}),
            },
        },
    };
};

// --- entry points -----------------------------------------------------------

/**
 * The projection after one record. A record at or before `lastIndex` was
 * already applied (a reconnect replays from the log) and changes nothing; a
 * record the browser cannot read only advances `lastIndex`.
 */
export const applyRecord = (
    run: RunProjection,
    { index, record }: IndexedRecord,
): RunProjection => {
    if (index <= run.lastIndex) return run;
    const next = isSessionRecord(record)
        ? applySession(run, record)
        : isProgressEvent(record)
          ? applyProgress(run, record)
          : run;
    return { ...next, lastIndex: index };
};

/** Replays records in order, as history replay and tests do. */
export const projectRecords = (
    records: Iterable<IndexedRecord>,
    from: RunProjection = emptyProjection(),
): RunProjection => {
    let run = from;
    for (const record of records) run = applyRecord(run, record);
    return run;
};

/** Prefer a working issue, then an issue with a transcript, when no URL selection exists. */
export const defaultIssueNumber = (run: RunProjection): number | undefined =>
    run.issueOrder.find((number) => run.issues[number]?.working) ??
    run.issueOrder.find(
        (number) => (run.issues[number]?.sessionIds.length ?? 0) > 0,
    ) ??
    run.issueOrder[0];