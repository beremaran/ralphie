import { describe, expect, test } from "bun:test";

import {
    makeSessionRegistry,
    resumingHarness,
} from "../src/workflow/app/resume.ts";
import type {
    HarnessOutcome,
    HarnessService,
    SessionRequest,
} from "../src/harness/ports.ts";
import { createIssueQueue } from "../src/issues/domain/queue.ts";
import { makeFakeHarness } from "./shared/fake-harness.ts";
import type { GitHubIssue } from "../src/github/domain.ts";

const request = (overrides: Partial<SessionRequest> = {}): SessionRequest => ({
    role: "implementer",
    issue: 42,
    harness: "claude",
    prompt: "Implement the issue.",
    directory: "/tmp/issue",
    access: "safe",
    timeoutMs: 60_000,
    ...overrides,
});

/** A harness that answers each call from a script, recording what it was asked. */
const scripted = (
    outcomes: ReadonlyArray<HarnessOutcome<unknown>>,
): { readonly service: HarnessService; readonly calls: SessionRequest[] } => {
    const calls: SessionRequest[] = [];
    let index = 0;
    const service = {
        run: async (input: SessionRequest) => {
            calls.push(input);
            const outcome = outcomes[Math.min(index, outcomes.length - 1)];
            index += 1;
            if (outcome === undefined) throw new Error("no outcome scripted");
            return outcome;
        },
    } as unknown as HarnessService;
    return { service, calls };
};

const ok = (harnessSessionID: string): HarnessOutcome<unknown> => ({
    ok: true,
    harnessSessionID,
    text: "done",
    value: undefined,
});
const failed = (harnessSessionID?: string): HarnessOutcome<unknown> => ({
    ok: false,
    failure: {
        kind: "harness",
        message: "could not resume",
        ...(harnessSessionID === undefined ? {} : { harnessSessionID }),
    },
});

describe("session registry (ADR-0009)", () => {
    test("records the latest session per role and seeds resumable ids that are taken once", () => {
        const registry = makeSessionRegistry();
        registry.seed(42, [{ role: "implementer", harnessSessionID: "s-1" }]);
        expect(registry.take(42, "implementer")).toBe("s-1");
        expect(registry.take(42, "implementer")).toBeUndefined();
        registry.record(42, { role: "implementer", harnessSessionID: "s-2" });
        expect(registry.recordedFor(42)).toEqual([
            { role: "implementer", harnessSessionID: "s-2" },
        ]);
        expect(registry.recordedFor(7)).toEqual([]);
    });
});

describe("resuming harness (ADR-0009)", () => {
    test("records every session id as its outcome arrives, and saves it at once", async () => {
        const registry = makeSessionRegistry();
        const saved: number[] = [];
        const { service } = scripted([ok("s-9")]);
        const harness = resumingHarness({
            harness: service,
            registry,
            onRecorded: async () => {
                saved.push(1);
            },
        });
        await harness.run(request());
        expect(registry.recordedFor(42)).toEqual([
            { role: "implementer", harnessSessionID: "s-9" },
        ]);
        expect(saved).toEqual([1]);
    });

    test("continues the saved session for the first session of a role, not a read-only one", async () => {
        const registry = makeSessionRegistry();
        registry.seed(42, [
            { role: "implementer", harnessSessionID: "s-1" },
            { role: "spec-reviewer", harnessSessionID: "s-2" },
        ]);
        const { service, calls } = scripted([ok("s-1"), ok("s-3")]);
        const harness = resumingHarness({
            harness: service,
            registry,
            onRecorded: async () => {},
        });
        await harness.run(
            request({ role: "spec-reviewer", access: "read-only" }),
        );
        await harness.run(request());
        await harness.run(request());
        expect(calls.map((call) => call.resumeSessionID)).toEqual([
            undefined,
            "s-1",
            undefined,
        ]);
    });

    test("a failed resume restarts the step fresh, without any attempt being spent here", async () => {
        const registry = makeSessionRegistry();
        registry.seed(42, [{ role: "implementer", harnessSessionID: "s-1" }]);
        const { service, calls } = scripted([failed(), ok("s-2")]);
        const harness = resumingHarness({
            harness: service,
            registry,
            onRecorded: async () => {},
        });
        const outcome = await harness.run(request());
        expect(outcome.ok).toBe(true);
        expect(calls.map((call) => call.resumeSessionID)).toEqual([
            "s-1",
            undefined,
        ]);
    });

    test("a session cut by Stop or End is not retried fresh", async () => {
        const registry = makeSessionRegistry();
        registry.seed(42, [{ role: "implementer", harnessSessionID: "s-1" }]);
        const controller = new AbortController();
        controller.abort();
        const { service, calls } = scripted([failed()]);
        const harness = resumingHarness({
            harness: service,
            registry,
            onRecorded: async () => {},
        });
        await harness.run(request({ signal: controller.signal }));
        expect(calls).toHaveLength(1);
    });

    test("a fake harness session is recorded with the id it reported", async () => {
        const registry = makeSessionRegistry();
        const fake = makeFakeHarness({
            roles: { implementer: { text: "ok", harnessSessionID: "fake-1" } },
        });
        const harness = resumingHarness({
            harness: fake.service,
            registry,
            onRecorded: async () => {},
        });
        await harness.run(request());
        expect(registry.recordedFor(42)).toEqual([
            { role: "implementer", harnessSessionID: "fake-1" },
        ]);
    });
});

const issue = (number: number): GitHubIssue => ({
    number,
    title: `Issue ${number}`,
    url: `https://github.com/owner/repo/issues/${number}`,
    body: null,
    labels: ["bug"],
    state: "open",
});

describe("restored queue progress (ADR-0009)", () => {
    test("a restored queue keeps its processed and completed counts and does not requeue completed issues", () => {
        const queue = createIssueQueue([{ issue: issue(43) }], {
            processedCount: 2,
            completedIssueNumbers: [41, 42],
        });
        expect(queue.processedCount()).toBe(2);
        expect(queue.snapshot().completedIssueNumbers).toEqual([41, 42]);
        expect(queue.next()?.number).toBe(43);
        expect(queue.processedCount()).toBe(3);
    });
});