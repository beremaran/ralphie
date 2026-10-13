import type { WorkflowSummary } from "../../workflow/ports.ts";

/** The first lifecycle line: which run this is and where its history lives. */
export const runStartedLine = (runId: string, runRoot: string): string =>
    `Ralphie run ${runId}: run history in ${runRoot}\n`;

/** The last lifecycle line: the outcome counts of the drained queue. */
export const runSummaryLine = (
    runId: string,
    counts: WorkflowSummary["counts"],
): string =>
    `Ralphie run ${runId} drained: ${counts.completed} completed, ` +
    `${counts["hand-off"]} hand-off, ${counts.skipped} skipped, ` +
    `${counts.deferred} deferred, ${counts.failed} failed.\n`;