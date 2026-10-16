import { RalphieError } from "../../shared/error.ts";
import type { RunLockContents, RunLockRecord, RunLockStore } from "../ports.ts";

/** What to do about an existing lock file. */
export type LockDecision =
    | { readonly action: "take-over"; readonly notice: string }
    | { readonly action: "refuse"; readonly message: string };

/** Decide, from the file's contents and the holder's liveness, what to do. */
export const decideLock = (
    existing: Exclude<RunLockContents, { kind: "absent" }>,
    isAlive: (pid: number) => boolean,
): LockDecision => {
    if (existing.kind === "unreadable") {
        return {
            action: "take-over",
            notice: "Taking over an unreadable run-history lock.",
        };
    }
    const { pid, kind, url } = existing.record;
    if (!isAlive(pid)) {
        return {
            action: "take-over",
            notice: `Taking over the run-history lock of ${kind} process ${pid}, which is no longer running.`,
        };
    }
    const holder =
        kind === "server" && url !== undefined
            ? `the Ralphie server at ${url}`
            : `Ralphie ${kind} process ${pid}`;
    return {
        action: "refuse",
        message: `Run history is locked by ${holder}. Wait for it to finish or stop it first.`,
    };
};

export type AcquiredRunLock = {
    /** Remove the lock; safe to call more than once. */
    readonly release: () => Promise<void>;
};

const TAKE_OVER_ATTEMPTS = 3;

/**
 * Take the run-history lock, taking over a dead holder's. A live holder makes
 * this fail, naming where the server listens or the holder's pid.
 */
export const acquireRunLock = async (
    store: RunLockStore,
    record: RunLockRecord,
    notify: (notice: string) => void,
): Promise<AcquiredRunLock> => {
    for (let attempt = 0; attempt < TAKE_OVER_ATTEMPTS; attempt += 1) {
        if (await store.create(record)) {
            let released = false;
            return {
                release: async () => {
                    if (released) return;
                    released = true;
                    await store.remove();
                },
            };
        }
        const existing = await store.read();
        if (existing.kind === "absent") continue;
        const decision = decideLock(existing, store.isAlive);
        if (decision.action === "refuse") {
            throw new RalphieError({ message: decision.message });
        }
        notify(decision.notice);
        await store.remove();
    }
    throw new RalphieError({
        message: "Could not take the run-history lock; try again.",
    });
};