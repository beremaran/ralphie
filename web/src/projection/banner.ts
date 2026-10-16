import type { RunView } from "../../../src/server/ports.ts";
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
    live?: Pick<RunView, "status" | "phase">,
): RunBanner | undefined => {
    if (live?.status === "interrupted") return { kind: "interrupted" };
    const stall = Object.values(run.stalls)[0];
    if (stall !== undefined)
        return { kind: "stalled", fault: stall.fault, message: stall.message };
    if (live?.phase === "stopping") return { kind: "stopping" };
    if (live?.phase === "paused") return { kind: "paused" };
    return undefined;
};