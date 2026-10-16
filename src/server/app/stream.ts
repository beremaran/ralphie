import type { Clock } from "../../run/ports.ts";
import type { RunEventSource, ServerChange } from "../ports.ts";
import {
    readEventLines,
    replayStartFor,
    SSE_PING_INTERVAL_MS,
    SSE_POLL_INTERVAL_MS,
    sseFrame,
    sseRetryFrame,
    ssePingFrame,
} from "./sse.ts";

export type RunStreamInput = {
    /** The run whose persisted records are streamed; absent for server-level changes only. */
    readonly run:
        | { readonly repository: string; readonly runId: string }
        | undefined;
    readonly lastEventId: string | null;
    readonly events: RunEventSource;
    readonly changes: {
        readonly subscribe: (
            listener: (change: ServerChange) => void,
        ) => () => void;
    };
    /** Server-level state a new client needs before live changes. */
    readonly initial: () => Promise<ReadonlyArray<ServerChange>>;
    readonly clock: Clock;
    /** Aborts when the client disconnects. */
    readonly signal: AbortSignal;
};

const serverFrame = (change: ServerChange): string =>
    change.type === "server-stopping"
        ? sseFrame({ event: "server-stopping", data: change })
        : sseFrame({ event: "server", data: change });

/**
 * One client's SSE body: a retry hint, the server-level state, then the viewed
 * run's records from `Last-Event-ID` on, tailing new lines as they are written.
 * The stream closes after `server-stopping`, or when the client goes away.
 */
export const makeRunStream = (
    input: RunStreamInput,
): ReadableStream<Uint8Array> => {
    const encoder = new TextEncoder();
    const closing = new AbortController();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let unsubscribe = (): void => {};

    const send = (text: string): void => {
        if (!closing.signal.aborted) controller?.enqueue(encoder.encode(text));
    };
    const close = (): void => {
        if (closing.signal.aborted) return;
        closing.abort();
        unsubscribe();
        try {
            controller?.close();
        } catch {
            // Already closed by the cancelling client.
        }
    };
    const sleep = (milliseconds: number): Promise<void> =>
        input.clock.sleep(milliseconds, closing.signal).catch(() => undefined);

    const tailRecords = async (run: { repository: string; runId: string }) => {
        let next = replayStartFor(input.lastEventId);
        while (!closing.signal.aborted) {
            const text = await input.events
                .read(run.repository, run.runId)
                .catch(() => undefined);
            if (text !== undefined) {
                const page = readEventLines(text, next);
                for (const { index, record } of page.records)
                    send(
                        sseFrame({ id: index, event: "record", data: record }),
                    );
                next = Math.max(next, page.lineCount);
            }
            await sleep(SSE_POLL_INTERVAL_MS);
        }
    };

    const keepAlive = async (): Promise<void> => {
        while (!closing.signal.aborted) {
            await sleep(SSE_PING_INTERVAL_MS);
            send(ssePingFrame);
        }
    };

    const sendInitial = async (): Promise<void> => {
        const initial = await input.initial().catch(() => []);
        for (const change of initial) send(serverFrame(change));
    };

    return new ReadableStream<Uint8Array>({
        start(streamController) {
            controller = streamController;
            send(sseRetryFrame);
            unsubscribe = input.changes.subscribe((change) => {
                send(serverFrame(change));
                if (change.type === "server-stopping") close();
            });
            input.signal.addEventListener("abort", close, { once: true });
            if (input.signal.aborted) close();
            void sendInitial();
            if (input.run !== undefined) void tailRecords(input.run);
            void keepAlive();
        },
        cancel() {
            close();
        },
    });
};