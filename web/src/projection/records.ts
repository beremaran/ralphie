import type { HarnessRole, SessionEvent } from "../../../src/harness/ports.ts";
import type { ProgressEvent } from "../../../src/progress/ports.ts";

/**
 * A `session_event` record, as `SessionEventRecord` in `src/run/ports.ts`
 * declares it. Restated here because that module's state imports pull Node
 * types into the browser build.
 */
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

/** One `events.jsonl` line as the server sends it: its line index and parsed value. */
export type IndexedRecord = {
    readonly index: number;
    readonly record: unknown;
};

export const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** A session transcript record. The browser trusts its server, so the check is shallow. */
export const isSessionRecord = (value: unknown): value is SessionEventRecord =>
    isObject(value) &&
    value.type === "session_event" &&
    typeof value.sessionID === "string" &&
    typeof value.issue === "number" &&
    isObject(value.event) &&
    typeof value.event.type === "string";

/** A workflow progress record. */
export const isProgressEvent = (value: unknown): value is ProgressEvent =>
    isObject(value) &&
    typeof value.stage === "string" &&
    typeof value.status === "string" &&
    typeof value.message === "string" &&
    typeof value.timestamp === "string";

/** A progress record's `details` field, or an empty object. */
export const detailsOf = (event: ProgressEvent): Record<string, unknown> =>
    isObject(event.details) ? event.details : {};

export const stringsIn = (value: unknown): string[] =>
    Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];

/** `{ number, title }` entries, as the queue-ready record lists them. */
export const queuedIssuesIn = (
    value: unknown,
): Array<{ number: number; title: string }> =>
    Array.isArray(value)
        ? value.flatMap((item) =>
              isObject(item) &&
              typeof item.number === "number" &&
              typeof item.title === "string"
                  ? [{ number: item.number, title: item.title }]
                  : [],
          )
        : [];