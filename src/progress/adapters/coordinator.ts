import type { SessionEventListener } from "../../harness/ports.ts";
import type { ProgressOutput, ProgressRenderMode } from "./progress.ts";
import type { ProgressReporterService, ProgressUpdate } from "../ports.ts";
import type { RunControl } from "../../run/ports.ts";
import type { CliRenderer } from "@opentui/core";

import {
    makeProgressOutput,
    makeProgressReporter,
    type ProgressRendererOptions,
} from "./progress.ts";
import { makePlainTranscript, sessionEventRecord } from "./plain-transcript.ts";
import { makeTuiProgressCoordinator } from "./tui.ts";

/**
 * The presentation boundary for one workflow run.
 *
 * `mode` selects the adapter: `interactive` renders an OpenTUI application,
 * `plain` writes append-only lines, and `json` writes JSON Lines. The
 * workflow only ever sees `progress.emit`; session events arrive through the
 * listener handed to the harness.
 */
export type ProgressCoordinator = {
    readonly progress: ProgressReporterService;
    readonly sessionListener: SessionEventListener;
    /** Interactive queue control; only the interactive adapter provides one. */
    readonly control?: RunControl;
    /** Resolves after the presentation adapter is ready to render. */
    readonly ready: Promise<void>;
    readonly dispose: () => Promise<void>;
};

/** Options for the shared progress and session output coordinator. */
export type ProgressCoordinatorOptions = Omit<
    ProgressRendererOptions,
    "output"
> & {
    /** Shared output sink, primarily useful for deterministic tests. */
    readonly output?: ProgressOutput;
    /** Test seam for the interactive renderer. */
    readonly createRenderer?: () => Promise<CliRenderer>;
    /** Test seam: replace the signal raised by quit. */
    readonly quit?: () => void;
};

const makePlainCoordinator = (
    options: ProgressCoordinatorOptions,
): ProgressCoordinator => {
    const output =
        options.output ??
        makeProgressOutput({
            mode: options.mode,
            write: options.write,
        });
    const reporter = makeProgressReporter({
        ...options,
        output,
    });
    const sessionListener = makePlainTranscript({
        mode: options.mode === "json" ? "json" : "plain",
        output,
    });

    const progress: ProgressReporterService = {
        emit: async (update: ProgressUpdate) => {
            await reporter.emit(update);
        },
    };

    return {
        progress,
        sessionListener,
        ready: Promise.resolve(),
        dispose: async () => {
            output.dispose();
        },
    };
};

/** Record every session event in the run log, whatever the display mode. */
const withSessionLog = (
    coordinator: ProgressCoordinator,
    options: ProgressCoordinatorOptions,
): ProgressCoordinator => {
    const { eventLog } = options;
    if (eventLog === undefined) return coordinator;
    return {
        ...coordinator,
        sessionListener: (event, context) => {
            eventLog.appendSessionEvent(sessionEventRecord(event, context));
            coordinator.sessionListener(event, context);
        },
    };
};

/** Construct the ordered progress and session presentation services for a run. */
export const makeProgressCoordinator = (
    options: ProgressCoordinatorOptions,
): ProgressCoordinator =>
    withSessionLog(
        options.mode === "interactive"
            ? makeTuiProgressCoordinator(options)
            : makePlainCoordinator(options),
        options,
    );

export type { ProgressRenderMode };