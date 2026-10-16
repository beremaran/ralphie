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
    /** True while any issue is frozen or the settings are invalid. */
    readonly isStalled: () => boolean;
    /** Resolves once nothing is frozen; at once when nothing is. */
    readonly waitWhileStalled: () => Promise<void>;
    /** Whether Stop or End ended this issue's frozen session. */
    readonly wasCutByStop: (issueNumber: number) => boolean;
    /** Wraps a harness so its sessions stall instead of failing. */
    readonly guard: (harness: HarnessService) => HarnessService;
    /**
     * Starts a `config` stall: the settings are invalid, so the run starts
     * nothing new until they are valid again. Idempotent while it lasts.
     */
    readonly beginSettingsStall: (message: string) => Promise<void>;
    /** Clears the `config` stall once valid settings have been read. */
    readonly endSettingsStall: () => Promise<void>;
};

export type StallTrackerDependencies = {
    readonly clock: Clock;
    readonly control: RunControlService;
    readonly progress: ProgressReporterService;
    /**
     * Resolves once the issue's settings name a different harness, model or
     * effort for the request's role (ADR-0010). A frozen step waits on it too,
     * so a model fault clears through a configuration change.
     */
    readonly assignmentChanged?: (
        request: AnyRequest,
        signal: AbortSignal,
    ) => Promise<void>;
    /**
     * The request rebuilt from the issue's current settings, taken when a
     * frozen step resumes. Undefined when Stop or End ends the wait first.
     */
    readonly currentRequest?: (
        request: AnyRequest,
    ) => Promise<AnyRequest | undefined>;
};

export const makeStallTracker = ({
    clock,
    control,
    progress,
    assignmentChanged,
    currentRequest,
}: StallTrackerDependencies): StallTracker => {
    const frozen = new Map<number, StallRecord>();
    const cutIssues = new Set<number>();
    let clearWaiters: Array<() => void> = [];
    /** The invalid-settings message while a `config` stall lasts. */
    let settingsFault: string | undefined;

    const isStalled = (): boolean =>
        frozen.size > 0 || settingsFault !== undefined;

    const beginSettingsStall = async (message: string): Promise<void> => {
        if (settingsFault !== undefined) return;
        settingsFault = message;
        await progress.emit({
            stage: "stall",
            status: "started",
            message: `stall started: the settings are invalid, so no new issue starts. ${message}`,
            details: { fault: "config", message },
        });
    };

    const endSettingsStall = async (): Promise<void> => {
        if (settingsFault === undefined) return;
        settingsFault = undefined;
        releaseWaitersIfClear();
        await progress.emit({
            stage: "stall",
            status: "succeeded",
            message: "stall cleared: the settings are valid again.",
            details: { fault: "config" },
        });
    };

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
            assignmentChanged?.(request, wake.signal).then(
                () => settle("probe"),
                () => undefined,
            );
        });
    };

    /**
     * One probe of a frozen request: resume its session by id when the step's
     * harness, model and effort are unchanged, or otherwise (or when the
     * harness cannot continue it) restart the step with a fresh session from
     * the refreshed request. Neither path spends an attempt.
     */
    const probe = async (
        run: RawRun,
        frozenRequest: AnyRequest,
        refreshed: AnyRequest,
        fault: HarnessFailure,
    ): Promise<HarnessOutcome<unknown>> => {
        const resumeID = fault.harnessSessionID;
        const sameAssignment =
            frozenRequest.harness === refreshed.harness &&
            frozenRequest.model === refreshed.model &&
            frozenRequest.effort === refreshed.effort;
        if (resumeID === undefined || !sameAssignment) {
            return await run(refreshed);
        }
        const resumed = await run({
            ...refreshed,
            prompt: CONTINUE_PROMPT,
            resumeSessionID: resumeID,
        });
        if (resumed.ok || isHaltingFailure(resumed.failure)) return resumed;
        return await run(refreshed);
    };

    /**
     * Waits for the fault to call for a probe, then rebuilds the request from
     * the current settings. Undefined when Stop or End cut the wait instead.
     */
    const awaitProbe = async (
        request: AnyRequest,
        fault: HarnessFailure,
        attempt: number,
    ): Promise<AnyRequest | undefined> => {
        if ((await awaitRecovery(request, fault, attempt)) === "cut") {
            return undefined;
        }
        return currentRequest === undefined
            ? request
            : await currentRequest(request);
    };

    /** Probes a frozen request until its fault clears; a cut ends it interrupted. */
    const recover = async (
        run: RawRun,
        request: AnyRequest,
        firstFault: HarnessFailure,
    ): Promise<HarnessOutcome<unknown>> => {
        let fault = firstFault;
        let frozenRequest = request;
        for (let attempt = 0; ; attempt += 1) {
            const refreshed = await awaitProbe(frozenRequest, fault, attempt);
            if (refreshed === undefined) {
                return await cutOff(request.issue, fault);
            }
            const outcome = await probe(run, frozenRequest, refreshed, fault);
            frozenRequest = refreshed;
            if (outcome.ok || !isHaltingFailure(outcome.failure)) {
                await clear(request.issue, fault);
                return outcome;
            }
            fault = outcome.failure;
            remember(request.issue, fault);
        }
    };

    /** Runs one request, freezing it on each environmental fault until it recovers. */
    const runGuarded = async (
        run: RawRun,
        request: AnyRequest,
    ): Promise<HarnessOutcome<unknown>> => {
        const first = await run(request);
        if (first.ok || !isHaltingFailure(first.failure)) return first;
        await begin(request.issue, first.failure);
        return await recover(run, request, first.failure);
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
        beginSettingsStall,
        endSettingsStall,
    };
};