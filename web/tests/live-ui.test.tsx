import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, cleanup, render, within } from "@testing-library/react";
import type { RunView } from "../../src/server/ports.ts";
import { App } from "../src/app/app.tsx";
import { createAppRouter } from "../src/app/router.tsx";
import type { EventSourceLike } from "../src/api/stream.ts";
import { createLiveClient } from "../src/live/client.ts";
import { repositoryList, stubApi } from "./support.ts";

afterEach(() => {
    cleanup();
});

class FakeSource implements EventSourceLike {
    readyState = 1;
    readonly listeners = new Map<
        string,
        Array<(event: MessageEvent) => void>
    >();

    constructor(readonly url: string) {}

    addEventListener(type: string, listener: (event: MessageEvent) => void) {
        this.listeners.set(type, [
            ...(this.listeners.get(type) ?? []),
            listener,
        ]);
    }

    close() {}

    emit(type: string, data: unknown, lastEventId = "") {
        const event = {
            data: JSON.stringify(data),
            lastEventId,
        } as MessageEvent;
        act(() => {
            for (const listener of this.listeners.get(type) ?? [])
                listener(event);
        });
    }
}

const fixtureLines = async () =>
    (
        await Bun.file(
            new URL("./fixtures/delivered-run.jsonl", import.meta.url),
        ).text()
    )
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown);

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

const renderLive = (
    path: string,
    extra?: (url: URL) => Response | undefined,
) => {
    stubApi((request) => {
        const url = new URL(request.url);
        const answered = extra?.(url);
        if (answered !== undefined) return answered;
        if (url.pathname === "/api/repositories")
            return Response.json({
                repositories: repositoryList([
                    { repository: "acme/one" },
                    { repository: "acme/two" },
                ]),
            });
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
    return { view, sources, latest: () => sources[sources.length - 1]! };
};

test("the rail's run-status dots and stalled badges are live", async () => {
    const { view, sources } = renderLive("/repos/acme/two");
    const nav = within(
        await view.findByRole("navigation", { name: "Repositories" }),
    );
    const one = await nav.findByRole("link", { name: /acme\/one/ });
    expect(within(one).queryByRole("img", { name: /^Run/ })).toBeNull();
    sources[0]!.emit("server", { type: "run", run: runView() });
    expect(within(one).getByRole("img", { name: "Run running" })).toBeTruthy();
    sources[0]!.emit("server", {
        type: "stall",
        runId: "run-1",
        repository: "acme/one",
        message: "stall started for #4: auth fault, the session is frozen.",
    });
    expect(within(one).getByText("stalled")).toBeTruthy();
    sources[0]!.emit("server", {
        type: "run",
        run: runView({ phase: "paused" }),
    });
    expect(within(one).getByRole("img", { name: "Run paused" })).toBeTruthy();
    sources[0]!.emit("server", {
        type: "run",
        run: runView({ status: "complete", live: false, phase: "ended" }),
    });
    expect(within(one).queryByRole("img", { name: /^Run/ })).toBeNull();
    expect(within(one).queryByText("stalled")).toBeNull();
});

test("the Run tab streams the open run's records into its issue tree", async () => {
    const { view, latest } = renderLive("/repos/acme/one");
    await view.findByText("No run is active for this repository.");
    latest().emit("server", { type: "run", run: runView() });
    expect(latest().url).toBe("/api/stream?run=run-1");
    const lines = await fixtureLines();
    const stall = lines.findIndex(
        (line) => (line as { stage?: string }).stage === "stall",
    );
    lines.slice(0, stall + 1).forEach((line, index) => {
        latest().emit("record", line, String(index));
    });
    const run = await view.findByRole("region", { name: "Run" });
    expect(within(run).getByRole("status").textContent).toContain(
        "stall started for #12",
    );
    expect(within(run).getByText(/#10 Add the widget API/)).toBeTruthy();
    expect(within(run).getByText(/#12 Unclear request/)).toBeTruthy();
});

test("a past run replays from its paged events", async () => {
    const lines = await fixtureLines();
    const { view } = renderLive("/repos/acme/one/history/run-1", (url) =>
        url.pathname === "/api/runs/run-1/events"
            ? Response.json({
                  from: Number(url.searchParams.get("from")),
                  next: lines.length,
                  events:
                      url.searchParams.get("from") === "0"
                          ? lines.map((record, index) => ({ index, record }))
                          : [],
              })
            : undefined,
    );
    const run = await view.findByRole("region", { name: "Run" });
    const blocked = await within(run).findByText(/#11 Document the widget API/);
    expect(blocked.closest("li")?.textContent).toContain("also blocked by #12");
    expect(within(run).queryByRole("status")).toBeNull();
});