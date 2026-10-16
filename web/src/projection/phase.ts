import type { RunPhase, RunView } from "../../../src/server/ports.ts";

/**
 * What the server's run view means to the UI. The one place the precedence
 * lives: an interruption first (it is resumed or ended by hand), then whether
 * the run is live at all, then its phase. The status label, the banner, the
 * controls and the rail dot all classify through here.
 */
export type RunClassification = "interrupted" | "inactive" | RunPhase;

export const classifyRun = (
    run: Pick<RunView, "status" | "live" | "phase"> | undefined,
): RunClassification | undefined => {
    if (run === undefined) return undefined;
    if (run.status === "interrupted") return "interrupted";
    if (!run.live) return "inactive";
    switch (run.phase) {
        case "ended":
            return "ended";
        case "paused":
            return "paused";
        case "stopping":
            return "stopping";
        default:
            return "running";
    }
};