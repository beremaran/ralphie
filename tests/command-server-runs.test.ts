import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runCommand } from "../src/command.ts";
import type { IssueWorkflowRuntime } from "../src/runtime.ts";
import { repositoryRunsDirectory } from "../src/run/adapters/layout.ts";
import { HARNESS_ROLES } from "../src/harness/ports.ts";
import {
    RUN_STATE_VERSION,
    RunStateStatus,
    type RunState,
} from "../src/run/state.ts";
import type {
    WorkflowOptions,
    WorkflowSummary,
} from "../src/workflow/ports.ts";
import {
    recordingFactories,
    temporaryDirectory,
    writeConfigDirectory,
} from "./shared/config-fixture.ts";

const REPO = "owner/repository";

const savedState = (runId: string): RunState => ({
    version: RUN_STATE_VERSION,
    status: RunStateStatus.Interrupted,
    runId,
    repository: REPO,
    branch: "main",
    roles: Object.fromEntries(
        HARNESS_ROLES.map((role) => [role, { harness: "claude" }]),
    ) as RunState["roles"],
    queue: { pending: [], completedIssueNumbers: [], processedCount: 0 },
    outcomes: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
});

const summaryFor = (runId: string): WorkflowSummary => ({
    runId,
    outcomes: [],
    counts: {
        completed: 0,
        "awaiting-merge": 0,
        "hand-off": 0,
        interrupted: 0,
        skipped: 0,
        deferred: 0,
        failed: 0,
    },
});

const waitFor = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 4000;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
};

/** Starts `ralphie run` on an ephemeral port and returns an authenticated JSON client. */
const startServer = async (
    factories: ReturnType<typeof recordingFactories>,
    state: string,
    config: string,
) => {
    const controller = new AbortController();
    const lines: string[] = [];
    const finished = runCommand(["run", "--port", "0", "--config", config], {
        signal: controller.signal,
        environment: { XDG_STATE_HOME: state },
        homeDirectory: "/nonexistent/ralphie-test-home",
        output: { stdout: (text) => lines.push(text), stderr: () => {} },
        factories,
    });
    await waitFor(() => lines.length > 0);
    const launch = new URL(lines[0]!.trim());
    const redirect = await fetch(launch, { redirect: "manual" });
    const cookie = redirect.headers.get("Set-Cookie")!.split(";")[0]!;
    const api = (path: string, method = "GET") =>
        fetch(`${launch.origin}${path}`, {
            method,
            headers: {
                Cookie: cookie,
                Origin: launch.origin,
                "Content-Type": "application/json",
            },
            ...(method === "POST" ? { body: "{}" } : {}),
        });
    return {
        api,
        stop: async () => {
            controller.abort();
            await finished;
        },
    };
};

test("a run started over the API runs through the workflow with its controls; shutdown interrupts it", async () => {
    const config = await writeConfigDirectory("{}");
    const state = await temporaryDirectory();
    const seen: Array<{
        options: WorkflowOptions;
        runtime: IssueWorkflowRuntime;
    }> = [];
    const factories = recordingFactories(() => {}, {
        runWorkflow: (options, runtime) =>
            new Promise((resolve) => {
                seen.push({ options, runtime });
                options.signal?.addEventListener(
                    "abort",
                    () => resolve(summaryFor(options.runId)),
                    { once: true },
                );
            }),
    });
    const server = await startServer(factories, state, config);
    const started = await server.api(`/api/repositories/${REPO}/runs`, "POST");
    expect(started.status).toBe(201);
    const { run } = (await started.json()) as { run: { runId: string } };
    await waitFor(() => seen.length === 1);
    const [first] = seen;
    expect(first!.options.runId).toBe(run.runId);
    expect(first!.runtime.runControl).toBeDefined();
    expect(first!.runtime.issueSettings).toBeDefined();

    const again = await server.api(`/api/repositories/${REPO}/runs`, "POST");
    expect(again.status).toBe(409);

    const paused = await server.api(`/api/runs/${run.runId}/pause`, "POST");
    expect(await paused.json()).toMatchObject({ run: { phase: "paused" } });
    expect(first!.runtime.runControl!.snapshot().phase).toBe("paused");

    const stream = await server.api(`/api/stream?run=${run.runId}`);
    expect(stream.headers.get("Content-Type")).toContain("text/event-stream");
    const reader = stream.body!.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain("retry: 2000");
    await reader.cancel();

    await server.stop();
    expect(first!.options.signal?.aborted).toBe(true);
});

test("an interrupted run is listed at startup and only resumes on request", async () => {
    const config = await writeConfigDirectory("{}");
    const state = await temporaryDirectory();
    const directory = join(
        repositoryRunsDirectory(join(state, "ralphie", "runs"), REPO),
        "run-saved",
    );
    await mkdir(directory, { recursive: true });
    await writeFile(
        join(directory, "state.json"),
        JSON.stringify(savedState("run-saved")),
    );
    const seen: WorkflowOptions[] = [];
    const factories = recordingFactories(() => {}, {
        runWorkflow: (options) =>
            new Promise((resolve) => {
                seen.push(options);
                options.signal?.addEventListener(
                    "abort",
                    () => resolve(summaryFor(options.runId)),
                    { once: true },
                );
            }),
    });
    const server = await startServer(factories, state, config);
    const listed = await server.api(`/api/runs?repository=${REPO}`);
    expect(await listed.json()).toMatchObject({
        runs: [{ runId: "run-saved", status: "interrupted", live: false }],
    });
    expect(seen).toEqual([]);

    const refused = await server.api(`/api/repositories/${REPO}/runs`, "POST");
    expect(refused.status).toBe(409);

    const resumed = await server.api("/api/runs/run-saved/resume", "POST");
    expect(resumed.status).toBe(200);
    await waitFor(() => seen.length === 1);
    expect(seen[0]!.runId).toBe("run-saved");
    expect(seen[0]!.resume).toMatchObject({ runId: "run-saved" });
    await server.stop();
});