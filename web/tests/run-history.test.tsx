import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { RunListEntry } from "../../src/server/ports.ts";
import { renderAt, repositoryList, stubApi } from "./support.ts";

// Hooks registered in a shared module bind to whichever file loads it first, so each file cleans up.
afterEach(cleanup);

const usage = {
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
};

const finished = (
    runId: string,
    summary: Partial<NonNullable<RunListEntry["summary"]>> = {},
): RunListEntry => ({
    runId,
    repository: "acme/one",
    status: "complete",
    live: false,
    stopRequested: false,
    updatedAt: 1,
    summary: {
        outcome: { kind: "drained" },
        startedAt: "2026-10-14T09:00:00.000Z",
        endedAt: "2026-10-14T10:30:00.000Z",
        delivered: 3,
        awaitingMerge: 0,
        handOffs: 1,
        usage,
        ...summary,
    },
});

const interrupted: RunListEntry = {
    runId: "run-open",
    repository: "acme/one",
    status: "interrupted",
    live: false,
    stopRequested: false,
    updatedAt: 2,
};

type Recorded = { method: string; path: string };

type HistoryFake = {
    runs: Array<RunListEntry>;
    remove?: (runId: string) => Response | undefined;
    events?: (url: URL) => Response | undefined;
};

const notFound = () =>
    Response.json(
        { error: { code: "not_found", message: "Unknown." } },
        { status: 404 },
    );

const answer = (input: HistoryFake, request: Request, url: URL): Response => {
    if (url.pathname === "/api/repositories")
        return Response.json({
            repositories: repositoryList([{ repository: "acme/one" }]),
        });
    if (url.pathname === "/api/runs" && request.method === "GET")
        return Response.json({ runs: input.runs });
    const run = /^\/api\/runs\/([^/]+)$/.exec(url.pathname);
    if (run !== null && request.method === "DELETE") {
        const refused = input.remove?.(run[1]!);
        if (refused !== undefined) return refused;
        input.runs.splice(
            input.runs.findIndex((entry) => entry.runId === run[1]),
            1,
        );
        return new Response(null, { status: 204 });
    }
    return input.events?.(url) ?? notFound();
};

const serveHistory = (input: HistoryFake) => {
    const requests: Array<Recorded> = [];
    stubApi((request) => {
        const url = new URL(request.url);
        requests.push({
            method: request.method,
            path: `${url.pathname}${url.search}`,
        });
        return answer(input, request, url);
    });
    return requests;
};

const deletes = (requests: ReadonlyArray<Recorded>) =>
    requests.filter((request) => request.method === "DELETE");

const historyTable = async (view: ReturnType<typeof renderAt>) =>
    within(await view.findByRole("table", { name: "Finished runs" }));

test("the History tab lists the repository's finished runs with their summary", async () => {
    const requests = serveHistory({
        runs: [
            interrupted,
            finished("run-2", {
                outcome: { kind: "ended", reason: "Ended from the server." },
                awaitingMerge: 2,
                usage: { ...usage, costUsd: 1.5 },
            }),
            finished("run-1"),
        ],
    });
    const view = renderAt("/repos/acme/one/history");
    const table = await historyTable(view);
    const rows = await table.findAllByRole("row");
    // A header row, then one row per finished run; the interrupted run is not history.
    expect(rows).toHaveLength(3);
    const headers = within(rows[0]!)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent);
    expect(headers).toEqual([
        "Outcome",
        "Started",
        "Ended",
        "Delivered",
        "Hand-offs",
        "Usage",
        "",
    ]);
    const ended = within(rows[1]!).getAllByRole("cell");
    expect(ended[0]?.textContent).toBe("ended");
    expect(ended[0]?.querySelector("[title]")?.getAttribute("title")).toBe(
        "Ended from the server.",
    );
    expect(ended[1]?.querySelector("time")?.getAttribute("dateTime")).toBe(
        "2026-10-14T09:00:00.000Z",
    );
    expect(ended[2]?.querySelector("time")?.getAttribute("dateTime")).toBe(
        "2026-10-14T10:30:00.000Z",
    );
    expect(ended[3]?.textContent).toBe("3 (+2 awaiting merge)");
    expect(ended[4]?.textContent).toBe("1");
    expect(ended[5]?.textContent).toBe("1,200 in · 300 out · $1.50");
    const drained = within(rows[2]!).getAllByRole("cell");
    expect(drained[0]?.textContent).toBe("drained");
    expect(drained[3]?.textContent).toBe("3");
    expect(drained[5]?.textContent).toBe("1,200 in · 300 out");
    expect(requests).toContainEqual({
        method: "GET",
        path: "/api/runs?repository=acme%2Fone",
    });
});

test("a finished run opens read-only on the Run screen, replayed from its events", async () => {
    serveHistory({
        runs: [finished("run-1")],
        events: (url) =>
            url.pathname === "/api/runs/run-1/events"
                ? Response.json({
                      from: 0,
                      next: 0,
                      events: [
                          {
                              index: 0,
                              record: {
                                  stage: "issue-queue",
                                  status: "info",
                                  message: "Issue queue ready with 1 issue.",
                                  details: {
                                      issues: [
                                          { number: 7, title: "Seven" },
                                          { number: 8, title: "Eight" },
                                      ],
                                  },
                                  runId: "run-1",
                                  timestamp: "2026-10-14T09:00:00.000Z",
                              },
                          },
                      ],
                  })
                : undefined,
    });
    const view = renderAt("/repos/acme/one/history");
    const table = await historyTable(view);
    fireEvent.click(await table.findByRole("link", { name: /drained/ }));
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe(
            "/repos/acme/one/history/run-1",
        ),
    );
    const run = await view.findByRole("region", { name: "Run" });
    expect(
        within(within(run).getByRole("tree", { name: "Issues" })).getByRole(
            "treeitem",
            { name: /#7 Seven/ },
        ),
    ).toBeTruthy();
    expect(within(run).getByRole("region", { name: "Issue #7" })).toBeTruthy();
    fireEvent.click(within(run).getByRole("button", { name: /#8 Eight/ }));
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe(
            "/repos/acme/one/history/run-1/issues/8",
        ),
    );
    expect(within(run).getByRole("region", { name: "Issue #8" })).toBeTruthy();
    expect(
        within(run).queryByRole("group", { name: "Run controls" }),
    ).toBeNull();
    expect(
        within(run).getByRole("button", { name: "Report a problem" }),
    ).toBeTruthy();
});

test("a past run's issue route replays the same run read-only", async () => {
    serveHistory({
        runs: [],
        events: (url) =>
            url.pathname === "/api/runs/run-9/events"
                ? Response.json({ from: 0, next: 0, events: [] })
                : undefined,
    });
    const view = renderAt("/repos/acme/one/history/run-9/issues/7");
    const run = await view.findByRole("region", { name: "Run" });
    expect(
        within(run).queryByRole("group", { name: "Run controls" }),
    ).toBeNull();
    expect(
        within(run).getByRole("button", { name: "Report a problem" }),
    ).toBeTruthy();
});

test("Delete asks for confirmation in the page and removes the run only once confirmed", async () => {
    const confirm = globalThis.window.confirm;
    globalThis.window.confirm = () => {
        throw new Error("window.confirm must not be used");
    };
    try {
        const requests = serveHistory({
            runs: [finished("run-2"), finished("run-1")],
        });
        const view = renderAt("/repos/acme/one/history");
        const table = await historyTable(view);
        const rows = await table.findAllByRole("row");
        fireEvent.click(
            within(rows[1]!).getByRole("button", { name: "Delete" }),
        );
        const dialog = await view.findByRole("dialog", {
            name: "Delete run run-2?",
        });
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        expect(view.queryByRole("dialog")).toBeNull();
        expect(deletes(requests)).toEqual([]);

        fireEvent.click(
            within(rows[1]!).getByRole("button", { name: "Delete" }),
        );
        fireEvent.click(
            within(await view.findByRole("dialog")).getByRole("button", {
                name: "Delete run",
            }),
        );
        await waitFor(() => expect(table.getAllByRole("row")).toHaveLength(2));
        expect(deletes(requests)).toEqual([
            { method: "DELETE", path: "/api/runs/run-2" },
        ]);
        expect(view.queryByRole("dialog")).toBeNull();
    } finally {
        globalThis.window.confirm = confirm;
    }
});

test("a refused delete shows the server's reason and keeps the run", async () => {
    serveHistory({
        runs: [finished("run-1")],
        remove: () =>
            Response.json(
                {
                    error: {
                        code: "run_unfinished",
                        message: "Run run-1 is interrupted.",
                    },
                },
                { status: 409 },
            ),
    });
    const view = renderAt("/repos/acme/one/history");
    const table = await historyTable(view);
    fireEvent.click(await table.findByRole("button", { name: "Delete" }));
    const dialog = await view.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete run" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
        "Run run-1 is interrupted.",
    );
    expect(table.getAllByRole("row")).toHaveLength(2);
});

test("a repository without finished runs says so", async () => {
    serveHistory({ runs: [interrupted] });
    const view = renderAt("/repos/acme/one/history");
    expect(await view.findByText("No finished runs yet.")).toBeTruthy();
    expect(view.queryByRole("table")).toBeNull();
});