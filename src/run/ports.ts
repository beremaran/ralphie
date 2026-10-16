import type { HarnessRole, SessionEvent } from "../harness/ports.ts";
import type { ProgressEvent } from "../progress/ports.ts";
import type { RunState } from "./state.ts";

/** Outbound port for durable run-state persistence. */
export type RunStateStoreService = {
    readonly save: (path: string, state: RunState) => Promise<void>;
};

/** One session event as recorded in the run log and JSON Lines output. */
export type SessionEventRecord = {
    readonly type: "session_event";
    readonly sessionID: string;
    readonly directory: string;
    readonly harness: string;
    readonly role: HarnessRole;
    readonly issue: number;
    readonly title?: string;
    readonly event: SessionEvent;
};

/**
 * Append-only audit of a run (`events.jsonl`): its progress events and the
 * transcript of every session, in the order they happened. It lives in run
 * history, outside the workspace, so it outlives workspace cleanup.
 */
export type RunEventLog = {
    /** Append one progress event; a no-op after {@link RunEventLog.close}. */
    readonly append: (event: ProgressEvent) => void;
    /** Append one session event; a no-op after {@link RunEventLog.close}. */
    readonly appendSessionEvent: (record: SessionEventRecord) => void;
    /** Stop persisting; later appends are ignored. */
    readonly close: () => void;
};
/** Injectable wall clock; adapters use the system clock, tests a fixed one. */
export type Clock = {
    readonly now: () => Date;
    /** Abortable polling delay, supplied by the runtime clock. */
    readonly sleep: (
        milliseconds: number,
        signal?: AbortSignal,
    ) => Promise<void>;
};

/** Injectable unique-id generator for run ids and temporary names. */
export type IdGenerator = {
    readonly next: () => string;
};

/**
 * Filesystem layout for one run, resolved by the composition root.
 *
 * Core code passes these values around and never composes paths itself.
 */
export type RunLayout = {
    /** Expanded workspace root. */
    readonly workspaceRoot: string;
    /** Disposable checkout directory for this run only. */
    readonly runWorkspace: string;
    readonly clonePath: string;
    readonly issueWorktreePath: (issueNumber: number) => string;
    /** Run history, outside the workspace; one directory per run. */
    readonly runsDirectory: string;
    /** `<runsDirectory>/<runId>` */
    readonly runRoot: string;
    readonly statePath: string;
    readonly eventLogPath: string;
    readonly issueArtifactsDirectory: (issueNumber: number) => string;
    readonly issueArtifactsPath: (issueNumber: number) => string;
    readonly diagnosticsDirectory: (issueNumber: number) => string;
    readonly diagnosticsPath: (issueNumber: number, name: string) => string;
};

/** Who holds the run-history lock: a headless drain or the local server. */
export type RunLockRecord = {
    readonly pid: number;
    readonly kind: "drain" | "server";
    /** Where the server listens; present only for `kind: "server"`. */
    readonly url?: string;
    readonly startedAt: string;
};

/** What the lock file held when it was read. */
export type RunLockContents =
    | { readonly kind: "absent" }
    | { readonly kind: "held"; readonly record: RunLockRecord }
    /** The file exists but is not a lock record, for example a torn write. */
    | { readonly kind: "unreadable" };

/** Outbound port for the single lock file in run history. */
export type RunLockStore = {
    /** Create the lock exclusively; false when it already exists. */
    readonly create: (record: RunLockRecord) => Promise<boolean>;
    readonly read: () => Promise<RunLockContents>;
    readonly remove: () => Promise<void>;
    readonly isAlive: (pid: number) => boolean;
};

/** One run found in a repository's run history. */
export type RunHistoryEntry = {
    readonly runId: string;
    /**
     * The status saved in the run's state; `unknown` when the file is missing
     * or is not JSON. Only `complete` counts as finished.
     */
    readonly status: "active" | "interrupted" | "complete" | "unknown";
    /** True once the run's state is `complete`; false while active or interrupted. */
    readonly finished: boolean;
    /** Epoch milliseconds of the run's last state update. */
    readonly updatedAt: number;
};

/**
 * One run's saved state as this build reads it: usable as it is, or saved by
 * a different state version or otherwise unreadable (never migrated).
 */
export type SavedRunState =
    | { readonly kind: "readable"; readonly state: RunState }
    | {
          readonly kind: "unreadable";
          readonly version: unknown;
          readonly message: string;
      }
    | { readonly kind: "missing" };

/** Outbound port for one repository's run history, scoped by `owner/repo`. */
export type RunHistory = {
    /** The repository's runs, newest first. */
    readonly list: (
        repository: string,
    ) => Promise<ReadonlyArray<RunHistoryEntry>>;
    /** Delete one run; rejects for a run that is active, interrupted or unknown. */
    readonly delete: (repository: string, runId: string) => Promise<void>;
    /** Read one run's saved state without migrating it. */
    readonly read: (
        repository: string,
        runId: string,
    ) => Promise<SavedRunState>;
    /**
     * Mark an unfinished run ended with `reason`, keeping the rest of its saved
     * state. Works on states this build cannot parse, which keep their version.
     */
    readonly end: (input: {
        readonly repository: string;
        readonly runId: string;
        readonly reason: string;
        /** ISO timestamp recorded as the run's last update. */
        readonly at: string;
    }) => Promise<void>;
};

/**
 * Where a run is in its controls: `running`, `paused` (not persisted),
 * `stopping` (a graceful stop was accepted; persisted) or `ended` (terminal).
 */
export type RunControlPhase = "running" | "paused" | "stopping" | "ended";

export type RunControlState = {
    readonly phase: RunControlPhase;
    /** Once a stop is accepted it stays true, even after End. */
    readonly stopRequested: boolean;
};

export type RunControlCommand = "pause" | "resume" | "stop" | "end";

/** Why a command was refused; the state is unchanged. */
export type RunControlRejection = "stopping" | "ended";

export type RunControlResult =
    | { readonly ok: true; readonly state: RunControlState }
    | { readonly ok: false; readonly reason: RunControlRejection };

/**
 * The controls of one run, exposed through a port the local server drives.
 * `signal` aborts on End; the workflow waits on `waitWhilePaused` at step
 * boundaries.
 */
export type RunControlService = {
    readonly snapshot: () => RunControlState;
    readonly pause: () => RunControlResult;
    readonly resume: () => RunControlResult;
    readonly stop: () => RunControlResult;
    readonly end: () => RunControlResult;
    readonly signal: AbortSignal;
    /** Resolves when the run is not paused: on resume, stop or end. */
    readonly waitWhilePaused: () => Promise<void>;
    /** Notified after each accepted change; returns the unsubscribe. */
    readonly subscribe: (
        listener: (state: RunControlState) => void,
    ) => () => void;
    /**
     * Notified each time Resume is accepted, even on a running run, so a
     * stalled issue probes its fault at once. Returns the unsubscribe.
     */
    readonly subscribeResume: (listener: () => void) => () => void;
};