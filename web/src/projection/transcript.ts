import type { SessionEvent } from "../../../src/harness/ports.ts";

/** One rendered unit of a session's transcript. Blocks arrive whole or in fragments. */
export type TranscriptBlock =
    | {
          readonly id: string;
          readonly kind: "text" | "thinking";
          readonly text: string;
          /** False while fragments may still be appended. */
          readonly done: boolean;
      }
    | {
          readonly id: string;
          readonly kind: "tool";
          readonly callId: string;
          readonly name: string;
          readonly input: Readonly<Record<string, unknown>>;
          /** Absent while the tool runs. */
          readonly result?: {
              readonly output: string;
              readonly isError: boolean;
          };
      }
    | { readonly id: string; readonly kind: "error"; readonly message: string };

/** Tokens and cost summed over usage events. Cost is absent until one reports it. */
export type Usage = {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly costUsd?: number;
};

export const zeroUsage: Usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
};

const addCost = (
    left: number | undefined,
    right: number | undefined,
): number | undefined =>
    left === undefined && right === undefined
        ? undefined
        : (left ?? 0) + (right ?? 0);

export const addUsage = (
    left: Usage,
    right: {
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens?: number;
        readonly cacheWriteTokens?: number;
        readonly costUsd?: number;
    },
): Usage => {
    const costUsd = addCost(left.costUsd, right.costUsd);
    return {
        inputTokens: left.inputTokens + right.inputTokens,
        outputTokens: left.outputTokens + right.outputTokens,
        cacheReadTokens: left.cacheReadTokens + (right.cacheReadTokens ?? 0),
        cacheWriteTokens: left.cacheWriteTokens + (right.cacheWriteTokens ?? 0),
        ...(costUsd === undefined ? {} : { costUsd }),
    };
};

type TextEvent = Extract<SessionEvent, { type: "assistant_text" }>;

const openBlockIndex = (
    blocks: ReadonlyArray<TranscriptBlock>,
    kind: "text" | "thinking",
): number => {
    for (let index = blocks.length - 1; index >= 0; index -= 1) {
        const block = blocks[index]!;
        if (block.kind === kind) return block.done ? -1 : index;
    }
    return -1;
};

const appendText = (
    sessionId: string,
    blocks: ReadonlyArray<TranscriptBlock>,
    event: TextEvent,
): TranscriptBlock[] => {
    const open = openBlockIndex(blocks, event.kind);
    if (open === -1)
        return [
            ...blocks,
            {
                id: `${sessionId}:${blocks.length}`,
                kind: event.kind,
                text: event.text,
                done: event.done,
            },
        ];
    const block = blocks[open] as Extract<
        TranscriptBlock,
        { kind: "text" | "thinking" }
    >;
    const next = [...blocks];
    next[open] = {
        ...block,
        text: block.text + event.text,
        done: event.done,
    };
    return next;
};

const attachResult = (
    sessionId: string,
    blocks: ReadonlyArray<TranscriptBlock>,
    event: Extract<SessionEvent, { type: "tool_result" }>,
): TranscriptBlock[] => {
    const result = { output: event.output, isError: event.isError };
    const index = blocks.findIndex(
        (block) => block.kind === "tool" && block.callId === event.callId,
    );
    if (index === -1)
        return [
            ...blocks,
            {
                id: `${sessionId}:${blocks.length}`,
                kind: "tool",
                callId: event.callId,
                name: event.name,
                input: {},
                result,
            },
        ];
    const next = [...blocks];
    next[index] = {
        ...(blocks[index] as TranscriptBlock),
        result,
    } as TranscriptBlock;
    return next;
};

/** A session's blocks after one event; events that add no block return the same array. */
export const foldTranscript = (
    sessionId: string,
    blocks: ReadonlyArray<TranscriptBlock>,
    event: SessionEvent,
): ReadonlyArray<TranscriptBlock> => {
    const id = `${sessionId}:${blocks.length}`;
    switch (event.type) {
        case "assistant_text":
            return appendText(sessionId, blocks, event);
        case "tool_call":
            return [
                ...blocks,
                {
                    id,
                    kind: "tool",
                    callId: event.callId,
                    name: event.name,
                    input: event.input,
                },
            ];
        case "tool_result":
            return attachResult(sessionId, blocks, event);
        case "error":
            return [...blocks, { id, kind: "error", message: event.message }];
        default:
            return blocks;
    }
};