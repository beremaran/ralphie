import type { z } from "zod";

import { isHaltingFailure } from "../../harness/failure-classification.ts";
import type {
    HarnessFailure,
    HarnessOutcome,
    HarnessService,
    SessionRequest,
} from "../../harness/ports.ts";
import type { ProgressReporterService } from "../../progress/ports.ts";
import type { Clock, RunControlService } from "../../run/ports.ts";

/**
 * Environmental faults stall the run (ADR-0007).
 *
 * A session that fails with a `transient`, `auth`, `model` or
 * `checkout_unreadable` fault is frozen rather than failed: the issue keeps
 * its checkout and its harness session, the run starts nothing new, and the
 * call waits until the fault clears. The waiting happens around every agent
 * session, so the issue code above never sees the fault, never hands off and
 * never spends an attempt. There is no timeout.
 *
 * Recovery per fault: `transient` and `auth` probe on a backoff, or at the
 * reset time the harness reported; `model` and `checkout_unreadable` probe
 * only when the operator resumes the run. A probe resumes the frozen session
 * by its harness id. If the harness cannot resume it, the step restarts with
 * a fresh session from the same request, which is built from the checkpointed
 * checkout. Stop or End on a stalled run ends the frozen issue interrupted.
 */

/** Sent when a frozen session resumes, so the model continues its own work. */
export const CONTINUE_PROMPT =
    "The environmental fault that stopped this session has cleared. Continue the task from where you stopped and give the final answer in the required form.";

export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
/** Added after a harness-reported reset time, so the probe lands after it. */
export const RESET_MARGIN_MS = 60_000;

/**
 * The next wall-clock time a harness reset hint names, such as `3:10pm` or
 * `15:10`, strictly after `now`. Undefined when the hint names no time of day.
 */
const parseTimeOfDay = (
    hint: string,
): { readonly hour: number; readonly minute: number } | undefined => {
    const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(hint.trim());
    if (match === null) return undefined;
    const [, hourText = "", minuteText, meridiem] = match;
    const minute = minuteText === undefined ? 0 : Number(minuteText);
    const hour = Number(hourText);
    if (minute > 59) return undefined;
    if (meridiem === undefined) {
        return hour <= 23 ? { hour, minute } : undefined;
    }
    if (hour < 1 || hour > 12) return undefined;
    const pm = meridiem.toLowerCase() === "pm";
    return { hour: (hour % 12) + (pm ? 12 : 0), minute };
};

export const nextResetAt = (hint: string, now: Date): Date | undefined => {
    const time = parseTimeOfDay(hint);
    if (time === undefined) return undefined;
    const reset = new Date(now);
    reset.setHours(time.hour, time.minute, 0, 0);
    if (reset.getTime() <= now.getTime()) reset.setDate(reset.getDate() + 1);
    return reset;
};

/**
 * How long a stalled session waits before its next probe, or undefined when
 * only Resume may probe it. `attempt` counts the failed probes so far.
 */
export const recoveryDelay = (
    fault: HarnessFailure,
    attempt: number,
    now: Date,
): number | undefined => {
    if (fault.kind !== "transient" && fault.kind !== "auth") return undefined;
    const resetAt =
        fault.resetHint === undefined
            ? undefined
            : nextResetAt(fault.resetHint, now);
    if (resetAt !== undefined) {
        return resetAt.getTime() - now.getTime() + RESET_MARGIN_MS;
    }
    return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
};

type StallRecord = {
    readonly issueNumber: number;
    readonly fault: HarnessFailure;
};

type AnyRequest = SessionRequest & { readonly resultSchema?: z.ZodType };

type RawRun = (request: AnyRequest) => Promise<HarnessOutcome<unknown>>;

export type StallTracker = {
    /** True while any issue of the run is frozen. */
    readonly isStalled: () => boolean;
    /** Resolves once no issue is frozen; at once when none is. */
    readonly waitWhileStalled: () => Promise<void>;
    /** Whether Stop or End ended this issue's frozen session. */
    readonly wasCutByStop: (issueNumber: number) => boolean;
    /** Wraps a harness so its sessions stall instead of failing. */
    readonly guard: (harness: HarnessService) => HarnessService;
};

export type StallTrackerDependencies = {
    readonly clock: Clock;
    readonly control: RunControlService;
    readonly progress: ProgressReporterService;
};

export const makeStallTracker = ({
    clock,
    control,
    progress,
}: StallTrackerDependencies): StallTracker => {
    const frozen = new Map<number, StallRecord>();
    const cutIssues = new Set<number>();
    let clearWaiters: Array<() => void> = [];

    const isStalled = (): boolean => frozen.size > 0;

    const releaseWaitersIfClear = (): void => {
        if (isStalled()) return;
        const waiters = clearWaiters;
        clearWaiters = [];
        for (const release of waiters) release();
    };

    const waitWhileStalled = (): Promise<void> =>
        isStalled()
            ? new Promise<void>((release) => {
                  clearWaiters.push(release);
              })
            : Promise.resolve();

    const faultDetails = (
        issueNumber: number,
        fault: HarnessFailure,
    ): Readonly<Record<string, unknown>> => ({
        issueNumber,
        fault: fault.kind,
        ...(fault.resetHint === undefined
            ? {}
            : { resetHint: fault.resetHint }),
        ...(fault.harnessSessionID === undefined
            ? {}
            : { harnessSessionID: fault.harnessSessionID }),
    });

    const begin = async (
        issueNumber: number,
        fault: HarnessFailure,
    ): Promise<void> => {
        cutIssues.delete(issueNumber);
        frozen.set(issueNumber, { issueNumber, fault });
        await progress.emit({
            stage: "stall",
            status: "started",
            message: `stall started for #${issueNumber}: ${fault.kind} fault, the session is frozen. ${fault.message}`,
            details: faultDetails(issueNumber, fault),
        });
    };

    const remember = (issueNumber: number, fault: HarnessFailure): void => {
        frozen.set(issueNumber, { issueNumber, fault });
    };

    const clear = async (
        issueNumber: number,
        fault: HarnessFailure,
    ): Promise<void> => {
        frozen.delete(issueNumber);
        releaseWaitersIfClear();
        await progress.emit({
            stage: "stall",
            status: "succeeded",
            message: `stall cleared for #${issueNumber}: ${fault.kind} fault cleared, the session resumed.`,
            details: faultDetails(issueNumber, fault),
        });
    };

    const cutOff = async (
        issueNumber: number,
        fault: HarnessFailure,
    ): Promise<HarnessOutcome<unknown>> => {
        frozen.delete(issueNumber);
        cutIssues.add(issueNumber);
        releaseWaitersIfClear();
        await progress.emit({
            stage: "stall",
            status: "info",
            message: `stall ended for #${issueNumber}: the run was stopped while the ${fault.kind} fault persisted; the issue is interrupted.`,
            details: faultDetails(issueNumber, fault),
        });
        return {
            ok: false,
            failure: {
                kind: "aborted",
                message: `Stopped while the ${fault.kind} fault stalled the session.`,
            },
        };
    };

    /** Resolves `probe` when the fault should be retried, `cut` when Stop or End ends the wait. */
    const awaitRecovery = (
        request: AnyRequest,
        fault: HarnessFailure,
        attempt: number,
    ): Promise<"probe" | "cut"> => {
        const state = control.snapshot();
        if (
            state.stopRequested ||
            state.phase === "ended" ||
            request.signal?.aborted === true
        ) {
            return Promise.resolve("cut");
        }
        return new Promise((resolve) => {
            const wake = new AbortController();
            let settled = false;
            const settle = (action: "probe" | "cut"): void => {
                if (settled) return;
                settled = true;
                wake.abort();
                unsubscribeStop();
                unsubscribeResume();
                request.signal?.removeEventListener("abort", cut);
                resolve(action);
            };
            const cut = (): void => settle("cut");
            const unsubscribeStop = control.subscribe((next) => {
                if (next.stopRequested || next.phase === "ended") cut();
            });
            const unsubscribeResume = control.subscribeResume(() =>
                settle("probe"),
            );
            request.signal?.addEventListener("abort", cut, { once: true });
            const delay = recoveryDelay(fault, attempt, clock.now());
            if (delay !== undefined) {
                clock.sleep(delay, wake.signal).then(
                    () => settle("probe"),
                    () => undefined,
                );
            }
        });
    };

    /**
     * One probe of a frozen request: resume its session by id, or, when the
     * harness cannot continue it, restart the step with a fresh session.
     */
    const probe = async (
        run: RawRun,
        request: AnyRequest,
        fault: HarnessFailure,
    ): Promise<HarnessOutcome<unknown>> => {
        const resumeID = fault.harnessSessionID;
        if (resumeID === undefined) return await run(request);
        const resumed = await run({
            ...request,
            prompt: CONTINUE_PROMPT,
            resumeSessionID: resumeID,
        });
        if (resumed.ok || isHaltingFailure(resumed.failure)) return resumed;
        return await run(request);
    };

    /** Runs one request, freezing it on each environmental fault until it recovers. */
    const runGuarded = async (
        run: RawRun,
        request: AnyRequest,
    ): Promise<HarnessOutcome<unknown>> => {
        let outcome = await run(request);
        if (outcome.ok || !isHaltingFailure(outcome.failure)) return outcome;
        let fault = outcome.failure;
        await begin(request.issue, fault);
        for (let attempt = 0; ; attempt += 1) {
            if ((await awaitRecovery(request, fault, attempt)) === "cut") {
                return await cutOff(request.issue, fault);
            }
            outcome = await probe(run, request, fault);
            if (outcome.ok || !isHaltingFailure(outcome.failure)) {
                await clear(request.issue, fault);
                return outcome;
            }
            fault = outcome.failure;
            remember(request.issue, fault);
        }
    };

    const guard = (harness: HarnessService): HarnessService => {
        const run = harness.run as unknown as RawRun;
        return {
            run: ((request: AnyRequest) =>
                runGuarded(run, request)) as HarnessService["run"],
        };
    };

    return {
        isStalled,
        waitWhileStalled,
        wasCutByStop: (issueNumber) => cutIssues.has(issueNumber),
        guard,
    };
};