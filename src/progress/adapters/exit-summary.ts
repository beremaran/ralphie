import type { DisplayQueueIssue } from "./display-state.ts";

export type ExitSummaryInput = {
    readonly runId: string;
    /** The run's final message, such as "Run completed: 3 completed, …". */
    readonly runMessage?: string;
    /** Every issue of the run with its final status. */
    readonly queue: ReadonlyArray<DisplayQueueIssue>;
    /** The last issue-execution message of each issue. */
    readonly issueMessages: ReadonlyMap<number, string>;
    readonly eventLogPath?: string;
};

const LINE_LIMIT = 200;

const oneLine = (value: string): string => {
    const line = value.replace(/\s+/g, " ").trim();
    return line.length <= LINE_LIMIT
        ? line
        : `${line.slice(0, LINE_LIMIT - 1)}…`;
};

/**
 * What stays on the terminal after the interactive view closes: the run's
 * outcome, every issue that needs a look (handed off or failed), and where
 * the full run log is. The view itself leaves nothing behind.
 */
export const exitSummary = (input: ExitSummaryInput): string => {
    const lines = [
        `Ralphie run ${input.runId}${
            input.runMessage === undefined
                ? ""
                : `: ${oneLine(input.runMessage)}`
        }`,
    ];
    for (const issue of input.queue) {
        if (issue.status !== "hand-off" && issue.status !== "failed") continue;
        const message = input.issueMessages.get(issue.number);
        lines.push(
            `  #${issue.number} ${issue.status}: ${oneLine(message ?? issue.title)}`,
        );
    }
    if (input.eventLogPath !== undefined) {
        lines.push(`Run log: ${input.eventLogPath}`);
    }
    return `${lines.join("\n")}\n`;
};