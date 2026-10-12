import type { SessionEvent } from "../harness/ports.ts";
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
/**
 * Interactive queue control, consulted between issues.
 *
 * `waitForQueue` resolves immediately while the queue runs and stays pending
 * while paused; resuming or stopping resolves it. `stopAfterCurrent` is only
 * read between issues, so the active issue always runs to completion before
 * the queue stops. Quitting the run remains the `AbortSignal`'s job.
 */
export type RunControl = {
    readonly waitForQueue: () => Promise<void>;
    readonly stopAfterCurrent: () => boolean;
};

/** Injectable wall clock; adapters use the system clock, tests a fixed one. */
export type Clock = {
    readonly now: () => Date;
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