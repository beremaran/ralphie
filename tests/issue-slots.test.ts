import { describe, expect, test } from "bun:test";
import { makeIssueSlotPool } from "../src/workflow/app/issue-slots.ts";

const limits = (concurrency: number, maxIssuesInFlight: number) => () =>
    Promise.resolve({ concurrency, maxIssuesInFlight });

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("issue slot pool", () => {
    test("grants the first request immediately and blocks the second at the run cap", async () => {
        const pool = makeIssueSlotPool();
        const first = await pool.acquire({
            runId: "run-a",
            limits: limits(1, 4),
        });
        let secondGranted = false;
        const second = pool.acquire({ runId: "run-a", limits: limits(1, 4) });
        void second.then(() => {
            secondGranted = true;
        });
        await settle();
        expect(secondGranted).toBe(false);
        first.release();
        const lease = await second;
        expect(secondGranted).toBe(true);
        lease.release();
    });

    test("caps total leases across runs and admits waiting requests first come first served", async () => {
        const pool = makeIssueSlotPool();
        const order: string[] = [];
        const a = await pool.acquire({ runId: "a", limits: limits(4, 2) });
        const b = await pool.acquire({ runId: "b", limits: limits(4, 2) });
        const waitingC = pool
            .acquire({ runId: "c", limits: limits(4, 2) })
            .then((lease) => {
                order.push("c");
                return lease;
            });
        const waitingD = pool
            .acquire({ runId: "d", limits: limits(4, 2) })
            .then((lease) => {
                order.push("d");
                return lease;
            });
        await settle();
        expect(order).toEqual([]);
        a.release();
        const c = await waitingC;
        await settle();
        expect(order).toEqual(["c"]);
        b.release();
        const d = await waitingD;
        expect(order).toEqual(["c", "d"]);
        c.release();
        d.release();
    });

    test("a request blocked by its own run cap does not block another run with room", async () => {
        const pool = makeIssueSlotPool();
        const a1 = await pool.acquire({ runId: "a", limits: limits(1, 4) });
        const blockedA = pool.acquire({ runId: "a", limits: limits(1, 4) });
        const b1 = await pool.acquire({ runId: "b", limits: limits(1, 4) });
        expect(b1).toBeDefined();
        a1.release();
        const a2 = await blockedA;
        a2.release();
        b1.release();
    });

    test("lowering a limit never revokes leases already granted", async () => {
        const pool = makeIssueSlotPool();
        let current = { concurrency: 2, maxIssuesInFlight: 2 };
        const read = () => Promise.resolve(current);
        const first = await pool.acquire({ runId: "a", limits: read });
        const second = await pool.acquire({ runId: "a", limits: read });
        current = { concurrency: 1, maxIssuesInFlight: 1 };
        let thirdGranted = false;
        const third = pool.acquire({ runId: "a", limits: read });
        void third.then(() => {
            thirdGranted = true;
        });
        await settle();
        expect(thirdGranted).toBe(false);
        first.release();
        await settle();
        expect(thirdGranted).toBe(false);
        second.release();
        const lease = await third;
        expect(thirdGranted).toBe(true);
        lease.release();
    });

    test("reads limits at each decision, so a raised cap admits a waiting request", async () => {
        const pool = makeIssueSlotPool();
        let current = { concurrency: 1, maxIssuesInFlight: 1 };
        const read = () => Promise.resolve(current);
        const held = await pool.acquire({ runId: "a", limits: read });
        const waiting = pool.acquire({ runId: "a", limits: read });
        current = { concurrency: 2, maxIssuesInFlight: 2 };
        // A raised limit is observed at the next decision: here, a new request.
        const probe = pool.acquire({ runId: "a", limits: read });
        const lease = await waiting;
        expect(lease).toBeDefined();
        held.release();
        const probeLease = await probe;
        lease.release();
        probeLease.release();
    });

    test("release is idempotent and does not free a second slot", async () => {
        const pool = makeIssueSlotPool();
        const lease = await pool.acquire({ runId: "a", limits: limits(1, 1) });
        let waitingGranted = false;
        const waiting = pool.acquire({ runId: "a", limits: limits(1, 1) });
        void waiting.then(() => {
            waitingGranted = true;
        });
        lease.release();
        lease.release();
        const next = await waiting;
        expect(waitingGranted).toBe(true);
        const extra = pool.acquire({ runId: "a", limits: limits(1, 1) });
        await settle();
        let extraGranted = false;
        void extra.then(() => {
            extraGranted = true;
        });
        await settle();
        expect(extraGranted).toBe(false);
        next.release();
        (await extra).release();
    });

    test("aborting a waiting request rejects it and wakes the next waiter", async () => {
        const pool = makeIssueSlotPool();
        const held = await pool.acquire({ runId: "a", limits: limits(1, 1) });
        const controller = new AbortController();
        const aborted = pool.acquire({
            runId: "a",
            limits: limits(1, 1),
            signal: controller.signal,
        });
        const survivor = pool.acquire({ runId: "b", limits: limits(1, 1) });
        controller.abort(new Error("stop waiting"));
        await expect(aborted).rejects.toThrow("stop waiting");
        held.release();
        const lease = await survivor;
        lease.release();
    });

    test("a failed limits read rejects only the affected request", async () => {
        const pool = makeIssueSlotPool();
        const broken = pool.acquire({
            runId: "a",
            limits: () => Promise.reject(new Error("config unreadable")),
        });
        await expect(broken).rejects.toThrow("config unreadable");
        const lease = await pool.acquire({ runId: "a", limits: limits(1, 1) });
        lease.release();
    });
});