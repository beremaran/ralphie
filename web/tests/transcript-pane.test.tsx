import "./support.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, cleanup, render, within } from "@testing-library/react";
import { App } from "../src/app/app.tsx";
import { createAppRouter } from "../src/app/router.tsx";
import { createLiveClient, offlineLiveClient } from "../src/live/client.ts";
import {
    applyRecord,
    projectRecords,
    type RunProjection,
} from "../src/projection/run.ts";
import { TranscriptPane } from "../src/transcript/transcript-pane.tsx";
import { FakeSource, repositoryList, stubApi } from "./support.ts";

afterEach(() => {
    cleanup();
});

const lines = async (): Promise<unknown[]> =>
    (
        await Bun.file(
            new URL("./fixtures/delivered-run.jsonl", import.meta.url),
        ).text()
    )
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as unknown);

const delivered = async (): Promise<RunProjection> =>
    projectRecords((await lines()).map((record, index) => ({ index, record })));

const withRecords = (
    run: RunProjection,
    records: ReadonlyArray<unknown>,
): RunProjection =>
    records.reduce<RunProjection>(
        (next, record, offset) =>
            applyRecord(next, { index: run.lastIndex + 1 + offset, record }),
        run,
    );

const fixerRecord = (event: Record<string, unknown>) => ({
    type: "session_event",
    sessionID: "s-fix-10",
    directory: "/work",
    harness: "claude",
    role: "fixer",
    issue: 10,
    event,
});

describe("TranscriptPane", () => {
    test("shows one chip per session, grouped by attempt, with usage", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={10} />,
        );
        const sessions = view.getByRole("navigation", { name: "Sessions" });
        const attempt = within(sessions).getByRole("group", {
            name: "Attempt 1",
        });
        const chips = within(attempt).getAllByRole("button");
        expect(chips.map((chip) => chip.textContent)).toEqual([
            expect.stringContaining("implementer"),
            expect.stringContaining("standards-reviewer"),
            expect.stringContaining("spec-reviewer"),
        ]);
        expect(chips[0]!.textContent).toContain("claude/opus");
        expect(chips[0]!.textContent).toContain("1,850 tokens · $0.38");
        expect(chips[1]!.textContent).toContain("codex/gpt-5");
    });

    test("defaults to the latest session and switches on a chip click", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={10} />,
        );
        const sessions = view.getByRole("navigation", { name: "Sessions" });
        const spec = within(sessions).getByRole("button", {
            name: /spec-reviewer/,
        });
        expect(spec.getAttribute("aria-pressed")).toBe("true");
        const log = view.getByRole("log");
        expect(within(log).getByText("Matches the spec.")).toBeTruthy();
        act(() => {
            within(sessions)
                .getByRole("button", { name: /implementer/ })
                .click();
        });
        expect(spec.getAttribute("aria-pressed")).toBe("false");
        expect(within(log).getByText("I'll add the endpoint.")).toBeTruthy();
        expect(within(log).getByText("Bash")).toBeTruthy();
        expect(within(log).getByText("Completed")).toBeTruthy();
        expect(within(log).getByText(/Thought for/)).toBeTruthy();
    });

    test("follows the working session and marks it with a dot", async () => {
        const run = withRecords(await delivered(), [
            fixerRecord({ type: "session_started" }),
            fixerRecord({
                type: "assistant_text",
                kind: "text",
                text: "Fixing the review findings.",
                done: true,
            }),
        ]);
        const view = render(<TranscriptPane run={run} issue={10} />);
        const fixer = view.getByRole("button", { name: /fixer/ });
        expect(fixer.getAttribute("aria-pressed")).toBe("true");
        expect(
            within(fixer).getByRole("img", { name: "Working" }),
        ).toBeTruthy();
        expect(
            within(view.getByRole("log")).getByText(
                "Fixing the review findings.",
            ),
        ).toBeTruthy();
    });

    test("shows a session's errors", async () => {
        const run = withRecords(await delivered(), [
            fixerRecord({ type: "session_started" }),
            fixerRecord({ type: "error", message: "The harness crashed." }),
        ]);
        const view = render(<TranscriptPane run={run} issue={10} />);
        expect(
            within(view.getByRole("log")).getByRole("alert").textContent,
        ).toContain("The harness crashed.");
    });

    test("heads the pane with the attempt, round and pull request", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={10} />,
        );
        const pane = view.getByRole("region", { name: "Issue #10" });
        expect(within(pane).getByText("#10 Add the widget API")).toBeTruthy();
        expect(within(pane).getByText("attempt 1/2 · round 1/3")).toBeTruthy();
        expect(
            within(pane)
                .getByRole("link", { name: "Pull request #31" })
                .getAttribute("href"),
        ).toBe("https://github.com/acme/widgets/pull/31");
        expect(
            within(pane).queryByRole("link", { name: "Hand-off comment" }),
        ).toBeNull();
    });

    test("links a handed-off issue's comment", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={12} />,
        );
        expect(
            view
                .getByRole("link", { name: "Hand-off comment" })
                .getAttribute("href"),
        ).toBe("https://github.com/acme/widgets/issues/12");
        expect(view.getByText(/needs-info/)).toBeTruthy();
    });

    test("links the exact hand-off comment once the run recorded its id", async () => {
        const run = withRecords(await delivered(), [
            {
                stage: "hand-off",
                status: "succeeded",
                message:
                    "Issue #12 handed off to needs-info (created comment).",
                issue: { number: 12, title: "Hand-off" },
                details: { commentId: 7 },
                runId: "run-1",
                timestamp: "2026-10-14T09:22:31.000Z",
            },
        ]);
        const view = render(<TranscriptPane run={run} issue={12} />);
        expect(
            view
                .getByRole("link", { name: "Hand-off comment" })
                .getAttribute("href"),
        ).toBe("https://github.com/acme/widgets/issues/12#issuecomment-7");
    });

    test("discloses the issue settings, highlighting keys changed since run start", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={12} />,
        );
        const toggle = view.getByRole("button", { name: /Settings/ });
        expect(toggle.textContent).toContain("2 changed");
        expect(view.queryByText("roles.implementer")).toBeNull();
        act(() => {
            toggle.click();
        });
        const settings = view.getByRole("list", { name: "Issue settings" });
        const implementer = within(settings)
            .getByText("roles.implementer")
            .closest("li")!;
        expect(implementer.getAttribute("data-changed")).toBe("true");
        expect(implementer.textContent).toContain("claude/opus · high");
        const fixer = within(settings).getByText("roles.fixer").closest("li")!;
        expect(fixer.getAttribute("data-changed")).toBe("false");
        expect(
            within(settings)
                .getByText("reviewRounds")
                .closest("li")
                ?.getAttribute("data-changed"),
        ).toBe("true");
    });

    test("says when an issue has no sessions yet", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={11} />,
        );
        expect(view.getByText("No sessions yet")).toBeTruthy();
    });

    test("says when the run has no such issue", async () => {
        const view = render(
            <TranscriptPane run={await delivered()} issue={99} />,
        );
        expect(view.getByText("Issue #99 is not in this run.")).toBeTruthy();
    });
});

const stubRepositories = (extra?: (url: URL) => Response | undefined) =>
    stubApi((request) => {
        const url = new URL(request.url);
        const answered = extra?.(url);
        if (answered !== undefined) return answered;
        if (url.pathname === "/api/repositories")
            return Response.json({
                repositories: repositoryList([{ repository: "acme/one" }]),
            });
        return Response.json(
            { error: { code: "not_found", message: "Unknown." } },
            { status: 404 },
        );
    });

describe("the issue route", () => {
    test("/repos/$owner/$repo/issues/$n shows the live run's issue transcript", async () => {
        stubRepositories();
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
            history: createMemoryHistory({
                initialEntries: ["/repos/acme/one/issues/10"],
            }),
            queryClient,
        });
        const view = render(
            <App router={router} queryClient={queryClient} live={live} />,
        );
        await view.findByText("The queue Ralphie would drain:", {
            exact: false,
        });
        const latest = () => sources[sources.length - 1]!;
        latest().emit("server", {
            type: "run",
            run: {
                runId: "run-1",
                repository: "acme/one",
                status: "active",
                live: true,
                phase: "running",
                stopRequested: false,
                updatedAt: 1,
            },
        });
        const records = await lines();
        // Up to the standards review starting: that session is working.
        records.slice(0, 19).forEach((record, index) => {
            latest().emit("record", record, String(index));
        });
        const pane = await view.findByRole("region", { name: "Issue #10" });
        const reviewer = within(pane).getByRole("button", {
            name: /standards-reviewer/,
        });
        expect(reviewer.getAttribute("aria-pressed")).toBe("true");
        expect(
            within(reviewer).getByRole("img", { name: "Working" }),
        ).toBeTruthy();
    });

    test("/repos/$owner/$repo/history/$runId/issues/$n opens the issue's transcript", async () => {
        const records = await lines();
        stubRepositories((url) => {
            if (url.pathname === "/api/runs/run-1/events")
                return Response.json({
                    from: Number(url.searchParams.get("from")),
                    next: records.length,
                    events:
                        url.searchParams.get("from") === "0"
                            ? records.map((record, index) => ({
                                  index,
                                  record,
                              }))
                            : [],
                });
            return undefined;
        });
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        });
        const router = createAppRouter({
            history: createMemoryHistory({
                initialEntries: ["/repos/acme/one/history/run-1/issues/12"],
            }),
            queryClient,
        });
        const view = render(
            <App
                router={router}
                queryClient={queryClient}
                live={offlineLiveClient()}
            />,
        );
        const pane = await view.findByRole("region", { name: "Issue #12" });
        expect(within(pane).getByText("#12 Unclear request")).toBeTruthy();
        expect(
            within(pane).getByRole("button", { name: /implementer/ }),
        ).toBeTruthy();
    });
});