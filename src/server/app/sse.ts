/** Server-Sent Events framing for the live stream. Pure: no I/O, no clock. */

/** Reconnect delay the browser uses after the stream drops. */
export const SSE_RETRY_MS = 2000;

/** How often a comment frame keeps an idle connection open. */
export const SSE_PING_INTERVAL_MS = 15_000;

/** How often the viewed run's event log is re-read for new records. */
export const SSE_POLL_INTERVAL_MS = 500;

export const sseRetryFrame = `retry: ${SSE_RETRY_MS}\n\n`;

export const ssePingFrame = ": ping\n\n";

/** One SSE message; `data` is JSON, so it is always a single line. */
export const sseFrame = (input: {
    readonly id?: number;
    readonly event?: string;
    readonly data: unknown;
}): string => {
    const lines: string[] = [];
    if (input.id !== undefined) lines.push(`id: ${input.id}`);
    if (input.event !== undefined) lines.push(`event: ${input.event}`);
    for (const line of JSON.stringify(input.data).split("\n"))
        lines.push(`data: ${line}`);
    return `${lines.join("\n")}\n\n`;
};

/** The first line to send for a `Last-Event-ID` header, or 0 for a fresh stream. */
export const replayStartFor = (lastEventId: string | null): number =>
    lastEventId !== null && /^\d+$/.test(lastEventId)
        ? Number(lastEventId) + 1
        : 0;

export type EventLinePage = {
    /** Complete (newline-terminated) lines in the text; the next index to read. */
    readonly lineCount: number;
    /** Records at or after `from`; a line that is not JSON keeps its index but is skipped. */
    readonly records: ReadonlyArray<{
        readonly index: number;
        readonly record: unknown;
    }>;
};

/**
 * Splits an events.jsonl text into records by line index. An unterminated
 * final line is still being written, so it is neither returned nor counted.
 */
export const readEventLines = (text: string, from: number): EventLinePage => {
    const complete = text.split("\n").slice(0, -1);
    const records: Array<{ index: number; record: unknown }> = [];
    complete.forEach((line, index) => {
        if (index < from) return;
        try {
            records.push({ index, record: JSON.parse(line) as unknown });
        } catch {
            // A corrupt line keeps its index so later records keep theirs.
        }
    });
    return { lineCount: complete.length, records };
};