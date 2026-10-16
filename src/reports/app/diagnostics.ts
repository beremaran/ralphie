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
    const lines = input.text.split("\n").filter(Boolean);
    const events: unknown[] = [];
    let bytes = 0;
    let truncated = false;
    for (const line of lines.slice(-2000).reverse()) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            continue;
        }
        const selected = selectedRecord(
            parsed,
            input.issue,
            input.includeTranscripts,
        );
        if (selected === undefined) continue;
        const safe = JSON.stringify(sanitize(selected)).slice(0, 12000);
        if (bytes + safe.length > 35000) {
            truncated = true;
            break;
        }
        try {
            events.push(JSON.parse(safe));
        } catch {
            events.push({ truncatedRecord: safe });
        }
        bytes += safe.length;
    }
    return sanitize({
        version: input.version,
        commit: input.commit,
        repository: input.repository,
        runId: input.runId,
        ...(input.issue === undefined ? {} : { issue: input.issue }),
        includeTranscripts: input.includeTranscripts,
        summary: input.summary,
        ...(input.assignments === undefined
            ? {}
            : { assignments: input.assignments }),
        events: events.reverse(),
        truncated: truncated || lines.length > 2000,
    }) as DiagnosticBundle;
};