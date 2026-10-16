import type { RunView } from "../../../src/server/ports.ts";
import { classifyRun } from "./phase.ts";
import type { RunProjection } from "./run.ts";

export type RunBanner =
    | { readonly kind: "interrupted" }
    | {
          readonly kind: "stalled";
          /** The environmental fault kind, such as `auth` or `transient`. */
          readonly fault: string;
          readonly message: string;
      }
    | { readonly kind: "stopping" }
    | { readonly kind: "paused" };

/**
 * The banner a run shows, most pressing first: interrupted, stalled, stopping,
 * paused. Stalls come from the records; the phase and status come from the
 * server's run view, since pause is not recorded.
 */
export const runBanner = (
    run: RunProjection,
    live?: Pick<RunView, "status" | "live" | "phase">,
): RunBanner | undefined => {
    const classification = classifyRun(live);
    if (classification === "interrupted") return { kind: "interrupted" };
    const stall = Object.values(run.stalls)[0];
    if (stall !== undefined)
        return { kind: "stalled", fault: stall.fault, message: stall.message };
    if (classification === "stopping") return { kind: "stopping" };
    if (classification === "paused") return { kind: "paused" };
    return undefined;
};