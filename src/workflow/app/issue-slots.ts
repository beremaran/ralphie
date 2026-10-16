import type {
    IssueSlotLease,
    IssueSlotPool,
    SchedulingLimits,
} from "../ports.ts";

type Waiter = {
    readonly runId: string;
    readonly limits: () => Promise<SchedulingLimits>;
    readonly signal: AbortSignal | undefined;
    readonly resolve: (lease: IssueSlotLease) => void;
    readonly reject: (error: unknown) => void;
};

/**
 * One process-wide pool of issue slots shared by every run.
 *
 * Admission is first come, first served among requests that fit: a request
 * blocked by its own run's concurrency cap never holds back a later request
 * from another run that has room. Limits are read at each decision, so a
 * change takes effect at the next admission; leases already granted are
 * never revoked by a lowered limit. Pure: it reads no clock and performs no
 * I/O beyond the caller's own limits reader.
 */
export const makeIssueSlotPool = (): IssueSlotPool => {
    let totalActive = 0;
    const activePerRun = new Map<string, number>();
    const waiting: Waiter[] = [];
    let draining = false;
    /** Bumped on every change to the active set, so stale limit reads are detected. */
    let generation = 0;

    const removeWaiter = (waiter: Waiter): boolean => {
        const index = waiting.indexOf(waiter);
        if (index === -1) return false;
        waiting.splice(index, 1);
        return true;
    };

    const grant = (waiter: Waiter): void => {
        removeWaiter(waiter);
        generation += 1;
        totalActive += 1;
        activePerRun.set(
            waiter.runId,
            (activePerRun.get(waiter.runId) ?? 0) + 1,
        );
        let released = false;
        waiter.resolve({
            release: () => {
                if (released) return;
                released = true;
                generation += 1;
                totalActive -= 1;
                const remaining = (activePerRun.get(waiter.runId) ?? 1) - 1;
                if (remaining === 0) activePerRun.delete(waiter.runId);
                else activePerRun.set(waiter.runId, remaining);
                schedule();
            },
        });
    };

    const admissible = (waiter: Waiter, limits: SchedulingLimits): boolean =>
        (activePerRun.get(waiter.runId) ?? 0) < limits.concurrency &&
        totalActive < limits.maxIssuesInFlight;

    /**
     * Reads the waiter's limits after the latest change to the active set. A
     * change during the read means the value may predate it, so the read repeats.
     */
    const currentLimits = async (waiter: Waiter): Promise<SchedulingLimits> => {
        for (;;) {
            const readAt = generation;
            const limits = await waiter.limits();
            if (readAt === generation) return limits;
        }
    };

    /** One pass over the waiting requests, in queue order. */
    const admitIfEligible = async (waiter: Waiter): Promise<void> => {
        let limits: SchedulingLimits;
        try {
            limits = await currentLimits(waiter);
        } catch (error) {
            removeWaiter(waiter);
            waiter.reject(error);
            return;
        }
        if (waiting.includes(waiter) && admissible(waiter, limits)) {
            grant(waiter);
        }
    };

    /** Repeats the pass while a change during it could have altered a decision. */
    const drain = async (): Promise<void> => {
        let passAt: number;
        do {
            passAt = generation;
            for (const waiter of [...waiting]) {
                if (waiting.includes(waiter)) await admitIfEligible(waiter);
            }
        } while (generation !== passAt);
        draining = false;
    };

    /**
     * Wake the admission pass. A change arriving while a pass runs starts another
     * pass after it, so no wakeup is lost.
     */
    const schedule = (): void => {
        if (draining) return;
        draining = true;
        void drain();
    };

    return {
        acquire: ({ runId, limits, signal }) =>
            new Promise<IssueSlotLease>((resolve, reject) => {
                const abortReason = (): unknown =>
                    signal?.reason ?? new Error("Slot wait aborted.");
                if (signal?.aborted) {
                    reject(abortReason());
                    return;
                }
                const waiter: Waiter = {
                    runId,
                    limits,
                    signal,
                    resolve: (lease) => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve(lease);
                    },
                    reject: (error) => {
                        signal?.removeEventListener("abort", onAbort);
                        reject(error);
                    },
                };
                function onAbort(): void {
                    if (!removeWaiter(waiter)) return;
                    generation += 1;
                    waiter.reject(abortReason());
                    schedule();
                }
                signal?.addEventListener("abort", onAbort, { once: true });
                waiting.push(waiter);
                generation += 1;
                schedule();
            }),
    };
};