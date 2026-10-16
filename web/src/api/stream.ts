import type { ServerChange } from "../../../src/server/ports.ts";
import type { IndexedRecord } from "../projection/records.ts";

/** The part of `EventSource` the stream uses; tests pass a fake. */
export type EventSourceLike = {
    readonly readyState: number;
    addEventListener(
        type: string,
        listener: (event: MessageEvent) => void,
    ): void;
    close(): void;
};

export type LiveStreamOptions = {
    /** The run whose records to stream; absent for server-level changes only. */
    readonly runId?: string;
    readonly onRecord: (record: IndexedRecord) => void;
    readonly onServerChange: (change: ServerChange) => void;
    readonly connect?: (url: string) => EventSourceLike;
    /** Runs `task` after `milliseconds`; returns a cancel. */
    readonly schedule?: (task: () => void, milliseconds: number) => () => void;
};

export type LiveStream = { readonly close: () => void };

/** Matches the server's `retry:` hint. */
const RETRY_MS = 2000;
const CLOSED = 2;

const defaultSchedule = (task: () => void, milliseconds: number) => {
    const timer = setTimeout(task, milliseconds);
    return () => clearTimeout(timer);
};

const parse = (event: MessageEvent): unknown => {
    try {
        return JSON.parse(String(event.data)) as unknown;
    } catch {
        return undefined;
    }
};

/**
 * Subscribes to `/api/stream`. While the connection retries on its own the
 * browser resends `Last-Event-ID`, so the server replays only what was missed.
 * A connection the browser gave up on is reopened after the retry delay; it
 * replays from the start, and the run store drops lines it already applied.
 * `server-stopping` ends the stream for good.
 */
export const openLiveStream = (options: LiveStreamOptions): LiveStream => {
    const connect = options.connect ?? ((url: string) => new EventSource(url));
    const schedule = options.schedule ?? defaultSchedule;
    const url =
        options.runId === undefined
            ? "/api/stream"
            : `/api/stream?run=${encodeURIComponent(options.runId)}`;
    let source: EventSourceLike | undefined;
    let cancelRetry = (): void => {};
    let closed = false;

    const close = (): void => {
        closed = true;
        cancelRetry();
        source?.close();
    };

    const open = (): void => {
        const current = connect(url);
        source = current;
        current.addEventListener("record", (event) => {
            const index = Number(event.lastEventId);
            if (Number.isInteger(index))
                options.onRecord({ index, record: parse(event) });
        });
        current.addEventListener("server", (event) => {
            const change = parse(event);
            if (change !== undefined)
                options.onServerChange(change as ServerChange);
        });
        current.addEventListener("server-stopping", () => {
            options.onServerChange({ type: "server-stopping" });
            close();
        });
        current.addEventListener("error", () => {
            if (closed || current.readyState !== CLOSED) return;
            cancelRetry = schedule(() => {
                if (!closed) open();
            }, RETRY_MS);
        });
    };

    open();
    return { close };
};