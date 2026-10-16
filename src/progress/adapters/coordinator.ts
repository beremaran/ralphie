import type {
    SessionEvent,
    SessionEventContext,
    SessionEventListener,
} from "../../harness/ports.ts";
import type { ProgressReporterService } from "../ports.ts";
import type { RunEventLog, SessionEventRecord } from "../../run/ports.ts";

/**
 * The presentation boundary for one workflow run.
 *
 * Every progress event and session event is recorded in the run's event log.
 * With `json` set, the same records are also written there as JSON Lines, so
 * `--output json` prints exactly what `events.jsonl` persists. The workflow
 * only ever sees `progress.emit`; session events arrive through the listener
 * handed to the harness.
 */
export type ProgressCoordinator = {
    readonly progress: ProgressReporterService;
    readonly sessionListener: SessionEventListener;
    readonly dispose: () => Promise<void>;
};

export type ProgressCoordinatorOptions = {
    readonly runId: string;
    readonly now?: () => Date;
    /** Audit sink for the run; the records it persists are the JSON output. */
    readonly eventLog?: RunEventLog;
    /** Receives each persisted record as one JSON Lines line; absent for none. */
    readonly json?: (text: string) => void;
    /** Receives the stall lines of the default lifecycle output; absent for none. */
    readonly lifecycle?: (text: string) => void;
};

/** The `session_event` record of one session event. */
export const sessionEventRecord = (
    event: SessionEvent,
    context: SessionEventContext,
): SessionEventRecord => ({
    type: "session_event",
    sessionID: context.sessionID,
    directory: context.directory,
    harness: context.harness,
    role: context.role,
    issue: context.issue,
    ...(context.title === undefined ? {} : { title: context.title }),
    event,
});

/** Construct the progress and session recording services for a run. */
export const makeProgressCoordinator = ({
    runId,
    now = () => new Date(),
    eventLog,
    json,
    lifecycle,
}: ProgressCoordinatorOptions): ProgressCoordinator => ({
    progress: {
        emit: async (update) => {
            const event = {
                ...update,
                runId,
                timestamp: now().toISOString(),
            };
            eventLog?.append(event);
            json?.(`${JSON.stringify(event)}\n`);
            // A stall is the one thing an unattended run must make visible.
            if (update.stage === "stall") lifecycle?.(`${update.message}\n`);
        },
    },
    sessionListener: (event, context) => {
        const record = sessionEventRecord(event, context);
        eventLog?.appendSessionEvent(record);
        json?.(`${JSON.stringify(record)}\n`);
    },
    dispose: async () => {},
});