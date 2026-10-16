import { IssueExecutionOutcomeKind } from "../../issues/app/execution-model.ts";
import type { SavedRunState } from "../../run/ports.ts";
import type { RunSummary, UsageTotal } from "../ports.ts";
import { readEventLines } from "./sse.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;

const ZERO: UsageTotal = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
};

const addUsage = (total: UsageTotal, event: Record<string, unknown>) => {
    const cost =
        typeof event.costUsd === "number"
            ? (total.costUsd ?? 0) + event.costUsd
            : total.costUsd;
    return {
        inputTokens: total.inputTokens + count(event.inputTokens),
        outputTokens: total.outputTokens + count(event.outputTokens),
        cacheReadTokens: total.cacheReadTokens + count(event.cacheReadTokens),
        cacheWriteTokens:
            total.cacheWriteTokens + count(event.cacheWriteTokens),
        ...(cost === undefined ? {} : { costUsd: cost }),
    };
};

const usageEvent = (record: unknown): Record<string, unknown> | undefined =>
    isObject(record) &&
    record.type === "session_event" &&
    isObject(record.event) &&
    record.event.type === "usage"
        ? record.event
        : undefined;

/** The first record's timestamp and the usage summed over every `usage` session event. */
const fromEvents = (
    text: string,
): { startedAt?: string; usage: UsageTotal } => {
    let startedAt: string | undefined;
    let usage = ZERO;
    for (const { record } of readEventLines(text, 0).records) {
        if (
            startedAt === undefined &&
            isObject(record) &&
            typeof record.timestamp === "string"
        )
            startedAt = record.timestamp;
        const event = usageEvent(record);
        if (event !== undefined) usage = addUsage(usage, event);
    }
    return { ...(startedAt === undefined ? {} : { startedAt }), usage };
};

const fromState = (saved: SavedRunState): Omit<RunSummary, "usage"> => {
    if (saved.kind !== "readable") return {};
    const { state } = saved;
    const kinds = state.outcomes.map(({ outcome }) => outcome);
    return {
        ...(state.runOutcome === undefined
            ? {}
            : { outcome: state.runOutcome }),
        endedAt: state.updatedAt,
        delivered: kinds.filter(
            (outcome) =>
                outcome.kind === IssueExecutionOutcomeKind.Completed &&
                outcome.completion === "pushed-commit",
        ).length,
        awaitingMerge: kinds.filter(
            (outcome) =>
                outcome.kind === IssueExecutionOutcomeKind.AwaitingMerge,
        ).length,
        handOffs: kinds.filter(
            (outcome) => outcome.kind === IssueExecutionOutcomeKind.HandOff,
        ).length,
    };
};

/** A finished run's History row, from its saved state and its `events.jsonl` text. */
export const summarizeRun = (
    saved: SavedRunState,
    events: string | undefined,
): RunSummary => {
    const { startedAt, usage } = fromEvents(events ?? "");
    return {
        ...fromState(saved),
        ...(startedAt === undefined ? {} : { startedAt }),
        usage,
    };
};