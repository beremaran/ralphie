import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { RunEventLog } from "../ports.ts";

export const makeRunEventLog = (input: {
    /** Destination of the JSON Lines audit file. */
    readonly path: string;
}): RunEventLog => {
    let closed = false;
    const write = (record: unknown): void => {
        if (closed) return;
        mkdirSync(dirname(input.path), { recursive: true });
        appendFileSync(input.path, `${JSON.stringify(record)}\n`, "utf8");
    };
    return {
        append: write,
        appendSessionEvent: write,
        close: () => {
            closed = true;
        },
    };
};