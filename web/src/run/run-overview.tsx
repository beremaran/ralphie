import type { RunView } from "../../../src/server/ports.ts";
import type { RunProjection } from "../projection/run.ts";
import { RunScreen } from "./run-screen.tsx";

/**
 * A run on the Run screen with no wiring: read-only without a live view.
 * Kept for callers that predate `RunScreen`; new code renders `RunScreen`.
 */
export const RunOverview = ({
    run,
    live,
}: {
    readonly run: RunProjection;
    /** The server's view of a live or interrupted run; absent for a past run. */
    readonly live?: RunView;
}) =>
    live === undefined ? (
        <RunScreen run={run} readOnly />
    ) : (
        <RunScreen run={run} live={live} />
    );