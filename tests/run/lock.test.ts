import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { makeFileRunLockStore } from "../../src/run/adapters/lock.ts";
import { acquireRunLock, decideLock } from "../../src/run/app/lock.ts";
import type { RunLockRecord } from "../../src/run/ports.ts";
import { makeFakeRunLockStore } from "../shared/run-lock-fake.ts";

const mine: RunLockRecord = {
    pid: 10,
    kind: "drain",
    startedAt: "2026-10-13T00:00:00.000Z",
};

describe("decideLock", () => {
    test("takes over a lock whose pid is dead", () => {
        const decision = decideLock(
            { kind: "held", record: { ...mine, pid: 99 } },
            () => false,
        );
        expect(decision.action).toBe("take-over");
    });

    test("takes over an unreadable lock", () => {
        expect(decideLock({ kind: "unreadable" }, () => true).action).toBe(
            "take-over",
        );
    });

    test("refuses a live drain, naming its pid", () => {
        const decision = decideLock(
            { kind: "held", record: { ...mine, pid: 99 } },
            () => true,
        );
        expect(decision).toMatchObject({ action: "refuse" });
        expect((decision as { message: string }).message).toContain("99");
    });

    test("refuses a live server, naming its URL", () => {
        const decision = decideLock(
            {
                kind: "held",
                record: {
                    ...mine,
                    pid: 99,
                    kind: "server",
                    url: "http://127.0.0.1:4100",
                },
            },
            () => true,
        );
        expect((decision as { message: string }).message).toContain(
            "http://127.0.0.1:4100",
        );
    });
});

describe("acquireRunLock", () => {
    test("holds the lock until released, once", async () => {
        const store = makeFakeRunLockStore();
        const lock = await acquireRunLock(store, mine, () => {});
        expect(store.held()).toEqual({ kind: "held", record: mine });
        await lock.release();
        await lock.release();
        expect(store.held()).toEqual({ kind: "absent" });
    });

    test("takes over a dead holder with a notice", async () => {
        const store = makeFakeRunLockStore(() => false);
        store.seed({ kind: "held", record: { ...mine, pid: 99 } });
        const notices: string[] = [];
        await acquireRunLock(store, mine, (notice) => notices.push(notice));
        expect(notices).toHaveLength(1);
        expect(store.held()).toEqual({ kind: "held", record: mine });
    });

    test("fails against a live holder and leaves its lock alone", async () => {
        const store = makeFakeRunLockStore(() => true);
        const other = { ...mine, pid: 99 };
        store.seed({ kind: "held", record: other });
        await expect(acquireRunLock(store, mine, () => {})).rejects.toThrow(
            "99",
        );
        expect(store.held()).toEqual({ kind: "held", record: other });
    });
});

describe("file run lock", () => {
    test("treats a torn lock file as unreadable and takes it over", async () => {
        const directory = await mkdtemp(join(tmpdir(), "ralphie-lock-"));
        try {
            const path = join(directory, "lock");
            await writeFile(path, "{not json");
            const store = makeFileRunLockStore(path);
            expect(await store.read()).toEqual({ kind: "unreadable" });
            const notices: string[] = [];
            await acquireRunLock(store, mine, (notice) => notices.push(notice));
            expect(notices).toHaveLength(1);
            expect(await store.read()).toEqual({ kind: "held", record: mine });
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    test("probes liveness by pid", () => {
        const store = makeFileRunLockStore("/unused");
        expect(store.isAlive(process.pid)).toBe(true);
        expect(store.isAlive(2 ** 22 + 12345)).toBe(false);
    });
});