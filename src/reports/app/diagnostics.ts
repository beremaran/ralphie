import type { DiagnosticBundle } from "../ports.ts";

/** Best-effort redaction precedes persistence and the sharing preview. */
export const redactDiagnostics = (text: string): string =>
    text
        .replace(
            /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{12,})\b/g,
            "[REDACTED]",
        )
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
        .replace(
            /((?:api[_-]?key|access[_-]?token|authorization|password|secret)[\"']?\s*[=:]\s*[\"']?)[^\s,;\"']+/gi,
            "$1[REDACTED]",
        )
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
        .replace(
            /([?&](?:token|key|secret|password)=)[^&\s]+/gi,
            "$1[REDACTED]",
        )
        .replace(/\/(?:home|Users)\/[^/\s]+/g, "/[HOME]");

const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object"
        ? (value as Record<string, unknown>)
        : undefined;
const sanitize = (value: unknown): unknown => {
    if (typeof value === "string") return redactDiagnostics(value);
    if (Array.isArray(value)) return value.map(sanitize);
    const record = object(value);
    if (record === undefined) return value;
    return Object.fromEntries(
        Object.entries(record).map(([key, item]) => [
            key,
            /^(?:password|secret|token|authorization|api[_-]?key|access[_-]?token)$/i.test(
                key,
            )
                ? "[REDACTED]"
                : sanitize(item),
        ]),
    );
};
const selectedRecord = (
    value: unknown,
    issue: number | undefined,
    transcripts: boolean,
): unknown | undefined => {
    const record = object(value);
    if (record === undefined) return undefined;
    const number = object(record.issue)?.number ?? record.issue;
    if (issue !== undefined && number !== undefined && number !== issue)
        return undefined;
    if (record.type === "session_event") {
        if (!transcripts) return undefined;
        return {
            type: record.type,
            role: record.role,
            harness: record.harness,
            issue: record.issue,
            event: record.event,
        };
    }
    // Deliberately omit arbitrary details, prompts, settings and filesystem paths.
    return {
        stage: record.stage,
        status: record.status,
        message: record.message,
        timestamp: record.timestamp,
        issue: object(record.issue)?.number,
    };
};

/** Bound serialized evidence without dropping JSON escaping or returning invalid JSON. */
const boundedSnapshot = (
    value: unknown,
    limit: number,
): { readonly value: unknown; readonly truncated: boolean } => {
    const serialized = JSON.stringify(value) ?? "null";
    if (serialized.length <= limit) return { value, truncated: false };
    let low = 0;
    let high = Math.min(limit, serialized.length);
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const length = JSON.stringify({
            truncated: true,
            preview: serialized.slice(0, middle),
        }).length;
        if (length <= limit) low = middle;
        else high = middle - 1;
    }
    return {
        value: { truncated: true, preview: serialized.slice(0, low) },
        truncated: true,
    };
};
const readSelected = (
    line: string,
    issue: number | undefined,
    transcripts: boolean,
): unknown | undefined => {
    try {
        return selectedRecord(JSON.parse(line), issue, transcripts);
    } catch {
        return undefined;
    }
};
const recentEvents = (
    input: {
        readonly text: string;
        readonly issue?: number;
        readonly includeTranscripts: boolean;
    },
    available: number,
) => {
    const lines = input.text.split("\n");
    const events: unknown[] = [];
    let size = 0;
    let truncated = false;
    for (let index = lines.length - 1; index >= 0; index--) {
        const selected = readSelected(
            lines[index]!,
            input.issue,
            input.includeTranscripts,
        );
        if (selected === undefined) continue;
        const snapshot = boundedSnapshot(sanitize(selected), 12000);
        const length =
            JSON.stringify(snapshot.value).length + Number(events.length > 0);
        if (events.length === 2000 || size + length > available) {
            truncated = true;
            break;
        }
        events.push(snapshot.value);
        size += length;
        truncated ||= snapshot.truncated;
    }
    return { events: events.reverse(), truncated };
};

export const collectDiagnostics = (input: {
    readonly version: string;
    readonly commit: string;
    readonly repository: string;
    readonly runId: string;
    readonly issue?: number;
    readonly includeTranscripts: boolean;
    readonly summary: unknown;
    readonly assignments?: DiagnosticBundle["assignments"];
    readonly text: string;
}): DiagnosticBundle => {
    const summary = boundedSnapshot(sanitize(input.summary), 6000);
    const assignments = sanitize(
        input.assignments,
    ) as DiagnosticBundle["assignments"];
    const assignmentsTooLarge = JSON.stringify(assignments ?? {}).length > 4000;
    const bundle: DiagnosticBundle = {
        version: input.version,
        commit: input.commit,
        repository: input.repository,
        runId: input.runId,
        ...(input.issue === undefined ? {} : { issue: input.issue }),
        includeTranscripts: input.includeTranscripts,
        summary: summary.value,
        ...(assignments === undefined || assignmentsTooLarge
            ? {}
            : { assignments }),
        events: [],
        truncated: summary.truncated || assignmentsTooLarge,
    };
    const safe = sanitize(bundle) as DiagnosticBundle;
    const recent = recentEvents(input, 40000 - JSON.stringify(safe).length);
    return {
        ...safe,
        events: recent.events,
        truncated: safe.truncated || recent.truncated,
    };
};