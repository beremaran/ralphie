import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import {
    cleanup,
    fireEvent,
    render,
    waitFor,
    within,
} from "@testing-library/react";
import type { RunView } from "../../src/server/ports.ts";
import { App } from "../src/app/app.tsx";
import { createAppRouter } from "../src/app/router.tsx";
import { createLiveClient } from "../src/live/client.ts";
import { FakeSource, repositoryList, stubApi } from "./support.ts";

afterEach(cleanup);

const runView = (overrides: Partial<RunView> = {}): RunView => ({
    runId: "run-1",
    repository: "acme/one",
    status: "active",
    live: true,
    phase: "running",
    stopRequested: false,
    updatedAt: 1,
    ...overrides,
});

const fixtureLines = async () =>
    (
        await Bun.file(
            new URL("./fixtures/delivered-run.jsonl", import.meta.url),
        ).text()
    )
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown);

type Sent = { method: string; path: string; body: string };

const renderRunTab = (
    path: string,
    answer: (request: Request, url: URL) => Response | undefined = () =>
        undefined,
) => {
    const sent: Sent[] = [];
    stubApi(async (request) => {
        const url = new URL(request.url);
        sent.push({
            method: request.method,
            path: url.pathname,
            body: await request.text(),
        });
        const answered = answer(request, url);
        if (answered !== undefined) return answered;
        if (url.pathname === "/api/repositories")
            return Response.json({
                repositories: repositoryList([{ repository: "acme/one" }]),
            });
        if (url.pathname === "/api/repositories/acme/one/limits")
            return Response.json({ concurrency: 3, maxIssuesInFlight: 2 });
        return Response.json(
            { error: { code: "not_found", message: "Unknown." } },
            { status: 404 },
        );
    });
    const sources: FakeSource[] = [];
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const live = createLiveClient({
        queryClient,
        connect: (url) => {
            const source = new FakeSource(url);
            sources.push(source);
            return source;
        },
    });
    const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: [path] }),
        queryClient,
    });
    const view = render(
        <App router={router} queryClient={queryClient} live={live} />,
    );
    return {
        view,
        router,
        sent,
        latest: () => sources[sources.length - 1]!,
    };
};

const streamRun = async (source: FakeSource) => {
    const lines = await fixtureLines();
    const stall = lines.findIndex(
        (line) => (line as { stage?: string }).stage === "stall",
    );
    lines.slice(0, stall).forEach((line, index) => {
        source.emit("record", line, String(index));
    });
};

test("with no active run, the start panel previews the queue and Start starts one", async () => {
    const { view, sent, latest } = renderRunTab(
        "/repos/acme/one",
        (request, url) => {
            if (url.pathname === "/api/repositories/acme/one/queue")
                return Response.json({
                    issues: [
                        {
                            number: 8,
                            title: "Ship it",
                            url: "https://github.com/acme/one/issues/8",
                            status: "eligible",
                            blockers: [],
                        },
                        {
                            number: 7,
                            title: "Then this",
                            url: "https://github.com/acme/one/issues/7",
                            status: "blocked",
                            blockers: [
                                {
                                    number: 9,
                                    url: "https://github.com/acme/one/issues/9",
                                },
                            ],
                            reason: "Blocked by open issues #9.",
                        },
                    ],
                });
            if (
                url.pathname === "/api/repositories/acme/one/runs" &&
                request.method === "POST"
            )
                return Response.json({ run: runView() }, { status: 201 });
            return undefined;
        },
    );
    const panel = within(
        await view.findByRole("region", { name: "Start a run" }),
    );
    const queue = within(
        await panel.findByRole("list", { name: "Queue preview" }),
    );
    const rows = queue.getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
        "#8Ship iteligible",
        "#7Then thisblocked by #9",
    ]);
    expect(panel.queryByRole("checkbox")).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "Start" }));
    await waitFor(() =>
        expect(
            sent.filter(
                (request) =>
                    request.method === "POST" &&
                    request.path === "/api/repositories/acme/one/runs",
            ),
        ).toEqual([
            {
                method: "POST",
                path: "/api/repositories/acme/one/runs",
                body: "",
            },
        ]),
    );
    latest().emit("server", { type: "run", run: runView() });
    expect(latest().url).toBe("/api/stream?run=run-1");
});

test("a refused start is shown on the panel", async () => {
    const { view } = renderRunTab("/repos/acme/one", (request, url) => {
        if (url.pathname === "/api/repositories/acme/one/queue")
            return Response.json({
                issues: [
                    {
                        number: 8,
                        title: "Ship it",
                        url: "https://github.com/acme/one/issues/8",
                        status: "eligible",
                        blockers: [],
                    },
                ],
            });
        if (url.pathname.endsWith("/runs") && request.method === "POST")
            return Response.json(
                {
                    error: {
                        code: "invalid_run_config",
                        message: "roles.implementer is invalid.",
                    },
                },
                { status: 422 },
            );
        return undefined;
    });
    const start = await view.findByRole("button", { name: "Start" });
    await view.findByRole("list", { name: "Queue preview" });
    fireEvent.click(start);
    expect((await view.findByRole("alert")).textContent).toBe(
        "roles.implementer is invalid.",
    );
});

test("Start is disabled while the queue is empty", async () => {
    const { view, sent } = renderRunTab("/repos/acme/one", (_request, url) => {
        if (url.pathname === "/api/repositories/acme/one/queue")
            return Response.json({ issues: [] });
        return undefined;
    });
    await view.findByText("No open issue matches the intake filters.");
    const start = view.getByRole("button", { name: "Start" });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(start);
    expect(
        sent.filter(
            (request) =>
                request.method === "POST" &&
                request.path === "/api/repositories/acme/one/runs",
        ),
    ).toEqual([]);
});

test("the live run header shows the effective cap and its controls drive the run", async () => {
    const { view, sent, latest } = renderRunTab(
        "/repos/acme/one",
        (request, url) =>
            url.pathname === "/api/runs/run-1/pause" &&
            request.method === "POST"
                ? Response.json({ run: runView({ phase: "paused" }) })
                : undefined,
    );
    await view.findByRole("button", { name: "Start" });
    latest().emit("server", { type: "run", run: runView() });
    await streamRun(latest());
    const run = await view.findByRole("region", { name: "Run" });
    expect(await within(run).findByText("Concurrency cap 2")).toBeTruthy();
    const pause = within(run).getByRole("button", { name: "Pause" });
    fireEvent.click(pause);
    await waitFor(() =>
        expect(
            sent.some(
                (request) =>
                    request.method === "POST" &&
                    request.path === "/api/runs/run-1/pause",
            ),
        ).toBe(true),
    );
    latest().emit("server", {
        type: "run",
        run: runView({ phase: "paused" }),
    });
    await waitFor(() =>
        expect(
            (
                within(run).getByRole("button", {
                    name: "Resume",
                }) as HTMLButtonElement
            ).disabled,
        ).toBe(false),
    );
    expect(within(run).getByRole("status").textContent).toContain("Paused");
});

test("the issue tree shows the run's current step while the queue is still being read", async () => {
    const { view, latest } = renderRunTab("/repos/acme/one");
    await view.findByRole("button", { name: "Start" });
    latest().emit("server", { type: "run", run: runView() });
    latest().emit(
        "record",
        {
            stage: "run",
            status: "info",
            message: "Ralphie started for acme/one on main.",
            runId: "run-1",
            timestamp: "2026-10-14T09:00:00.000Z",
        },
        "0",
    );
    latest().emit(
        "record",
        {
            stage: "repository-preparation",
            status: "started",
            message: "Preparing acme/one on main...",
            runId: "run-1",
            timestamp: "2026-10-14T09:00:01.000Z",
        },
        "1",
    );
    const run = await view.findByRole("region", { name: "Run" });
    expect(
        await within(run).findByText("Preparing acme/one on main..."),
    ).toBeTruthy();
    expect(within(run).queryByText("No issues yet.")).toBeNull();
});

test("a refused command is shown in the run header", async () => {
    const { view, latest } = renderRunTab("/repos/acme/one", (request, url) =>
        url.pathname === "/api/runs/run-1/stop" && request.method === "POST"
            ? Response.json(
                  {
                      error: {
                          code: "ended",
                          message: "Run run-1 is ended.",
                      },
                  },
                  { status: 409 },
              )
            : undefined,
    );
    await view.findByRole("button", { name: "Start" });
    latest().emit("server", { type: "run", run: runView() });
    await streamRun(latest());
    fireEvent.click(await view.findByRole("button", { name: "Stop" }));
    expect((await view.findByRole("alert")).textContent).toBe(
        "Run run-1 is ended.",
    );
});

test("selecting an issue opens its URL on the Run tab", async () => {
    const { view, router, latest } = renderRunTab("/repos/acme/one");
    await view.findByRole("button", { name: "Start" });
    latest().emit("server", { type: "run", run: runView() });
    await streamRun(latest());
    fireEvent.click(await view.findByRole("button", { name: /^#10/ }));
    await waitFor(() =>
        expect(router.state.location.pathname).toBe(
            "/repos/acme/one/issues/10",
        ),
    );
    expect(
        view
            .getByRole("treeitem", { name: /^#10\b/ })
            .getAttribute("aria-selected"),
    ).toBe("true");
});

test("a stall prefixes the title with a warning sign and raises a toast", async () => {
    document.title = "Ralphie";
    const { view, latest } = renderRunTab("/repos/acme/one");
    await view.findByRole("button", { name: "Start" });
    latest().emit("server", { type: "run", run: runView() });
    expect(document.title).toBe("Ralphie");
    latest().emit("server", {
        type: "stall",
        runId: "run-1",
        repository: "acme/one",
        message: "stall started for #4: auth fault, the session is frozen.",
    });
    expect(document.title).toBe("⚠ Ralphie");
    expect(await view.findByText("acme/one stalled")).toBeTruthy();
    expect(
        view.getByText("Issue #4 is held until the fault clears."),
    ).toBeTruthy();
    latest().emit("server", {
        type: "stall",
        runId: "run-1",
        repository: "acme/one",
        message: "stall cleared for #4: auth fault cleared.",
    });
    expect(document.title).toBe("Ralphie");
});