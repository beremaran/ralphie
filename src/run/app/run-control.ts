import type { HarnessService } from "../../harness/ports.ts";
import type {
    RunControlCommand,
    RunControlResult,
    RunControlService,
    RunControlState,
} from "../ports.ts";

export const initialRunControlState: RunControlState = {
    phase: "running",
    stopRequested: false,
};

const accepted = (state: RunControlState): RunControlResult => ({
    ok: true,
    state,
});

/**
 * Run-control phases, free of I/O and of the clock.
 *
 *  * - `running`: issues start and proceed.
 * - `paused`: no issue starts; in-flight issues hold at their next step
 *   boundary with their sessions kept. Not persisted.
 * - `stopping`: nothing new starts; progressing issues finish, then the run
 *   ends. Reached from `running` or `paused` (a stop thaws a pause). Persisted.
 * - `ended`: terminal. Sessions and polls are cut; a mutation already started
 *   finishes; issues end `interrupted`.
 */
/**
 * Applies one command. Every transition is decided here; the holder below only
 * stores the result and notifies listeners.
 */
export const reduceRunControl = (
    state: RunControlState,
    command: RunControlCommand,
): RunControlResult => {
    if (command === "end") {
        return accepted({ ...state, phase: "ended" });
    }
    if (state.phase === "ended") return { ok: false, reason: "ended" };
    switch (command) {
        case "pause":
            if (state.phase === "stopping")
                return { ok: false, reason: "stopping" };
            return accepted({ ...state, phase: "paused" });
        case "resume":
            if (state.phase === "stopping")
                return { ok: false, reason: "stopping" };
            return accepted({ ...state, phase: "running" });
        case "stop":
            return accepted({ phase: "stopping", stopRequested: true });
    }
};

/**
 * The per-run controller the workflow reads and the server drives. It holds
 * the current state, releases paused waiters, notifies subscribers on accepted
 * changes, and aborts `signal` on End.
 */
export const makeRunControl = (
    initial: RunControlState = initialRunControlState,
): RunControlService => {
    let state = initial;
    const abort = new AbortController();
    const listeners = new Set<(state: RunControlState) => void>();
    const resumeListeners = new Set<() => void>();
    let resumeWaiters: Array<() => void> = [];

    const releaseWaiters = (): void => {
        const waiters = resumeWaiters;
        resumeWaiters = [];
        for (const release of waiters) release();
    };

    const notify = (previous: RunControlState, command: RunControlCommand) => {
        const changed =
            state.phase !== previous.phase ||
            state.stopRequested !== previous.stopRequested;
        if (changed) for (const listener of listeners) listener(state);
        if (command === "resume")
            for (const listener of resumeListeners) listener();
    };

    const apply = (command: RunControlCommand): RunControlResult => {
        const result = reduceRunControl(state, command);
        if (!result.ok) return result;
        const previous = state;
        state = result.state;
        if (state.phase !== "paused") releaseWaiters();
        if (command === "end") abort.abort();
        notify(previous, command);
        return result;
    };

    return {
        snapshot: () => state,
        pause: () => apply("pause"),
        resume: () => apply("resume"),
        stop: () => apply("stop"),
        end: () => apply("end"),
        signal: abort.signal,
        waitWhilePaused: () =>
            state.phase !== "paused"
                ? Promise.resolve()
                : new Promise<void>((release) => {
                      resumeWaiters.push(release);
                  }),
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        subscribeResume: (listener) => {
            resumeListeners.add(listener);
            return () => {
                resumeListeners.delete(listener);
            };
        },
    };
};

/**
 * Holds every agent session at its start while the run is paused. Sessions
 * already running keep going: a pause takes effect at the next step boundary.
 */
export const holdSessionsWhilePaused = (
    harness: HarnessService,
    control: Pick<RunControlService, "waitWhilePaused">,
): HarnessService =>
    ({
        run: (request: Parameters<HarnessService["run"]>[0]) =>
            control.waitWhilePaused().then(() => harness.run(request)),
    }) as HarnessService;