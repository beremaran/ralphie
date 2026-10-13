import type { WorkflowSummary } from "../../workflow/ports.ts";

/** The first lifecycle line: which run this is and where its history lives. */
export const runStartedLine = (runId: string, runRoot: string): string =>
    `Ralphie run ${runId}: run history in ${runRoot}\n`;

/** The last lifecycle line: the outcome counts of the drained queue. */
export const runSummaryLine = (
    runId: string,
    counts: WorkflowSummary["counts"],
    outcomes: WorkflowSummary["outcomes"] = [],
): string =>
    `Ralphie run ${runId} drained: ${counts.completed} completed, ${counts["awaiting-merge"]} awaiting merge, ` +
    `${counts["hand-off"]} hand-off, ${counts.skipped} skipped, ` +
    `${counts.deferred} deferred, ${counts.failed} failed.\n` +
    outcomes
        .flatMap(({ issueNumber, outcome }) =>
            outcome.kind === "awaiting-merge"
                ? [
                      `Issue #${issueNumber} awaiting merge: ${outcome.pullRequestUrl}\n`,
                  ]
                : [],
        )
        .join("");