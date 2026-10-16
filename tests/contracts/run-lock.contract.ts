import { describe, expect, test } from "bun:test";

import type { RunLockRecord, RunLockStore } from "../../src/run/ports.ts";

export type RunLockHarness = {
    readonly name: string;
    readonly make: () => Promise<{
        readonly store: RunLockStore;
        readonly cleanup: () => Promise<void>;
    }>;
};

const record = (pid: number): RunLockRecord => ({
    pid,
    kind: "drain",
    startedAt: "2026-10-13T00:00:00.000Z",
});

/** Shared behavioral contract for every `RunLockStore`. */
export const runRunLockContract = (harness: RunLockHarness): void => {
    describe(`RunLockStore contract: ${harness.name}`, () => {
        const withStore = async (
            body: (store: RunLockStore) => Promise<void>,
        ): Promise<void> => {
            const { store, cleanup } = await harness.make();
            try {
                await body(store);
            } finally {
                await cleanup();
            }
        };

        test("starts absent and is created exclusively", () =>
            withStore(async (store) => {
                expect(await store.read()).toEqual({ kind: "absent" });
                expect(await store.create(record(1))).toBe(true);
                expect(await store.create(record(2))).toBe(false);
                expect(await store.read()).toEqual({
                    kind: "held",
                    record: record(1),
                });
            }));

        test("removing frees the lock and is idempotent", () =>
            withStore(async (store) => {
                await store.create(record(1));
                await store.remove();
                await store.remove();
                expect(await store.read()).toEqual({ kind: "absent" });
                expect(await store.create(record(2))).toBe(true);
            }));
    });
};