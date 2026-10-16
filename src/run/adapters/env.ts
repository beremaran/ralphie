import { randomUUID } from "node:crypto";

import type { Clock, IdGenerator } from "../ports.ts";

/** System wall clock for production runs. */
export const systemClock: Clock = {
    now: () => new Date(),
    sleep: async (milliseconds, signal) => {
        signal?.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
            const finish = () => {
                signal?.removeEventListener("abort", abort);
                resolve();
            };
            const timer = setTimeout(finish, milliseconds);
            const abort = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abort);
                reject(signal?.reason);
            };
            signal?.addEventListener("abort", abort, { once: true });
        });
    },
};

/** Cryptographically random run/artifact ids. */
export const makeIdGenerator = (): IdGenerator => ({
    next: () => randomUUID(),
});