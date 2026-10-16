import "./dom.ts";
import { afterEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { ReportProblem } from "../src/reports/reports.tsx";

const originalFetch = globalThis.fetch;
afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
});
test("reporting previews first, inherits the run harness, and changing sharing preferences invalidates preview", async () => {
    const calls: { path: string; body: unknown }[] = [];
    let finishPreview!: () => void;
    const previewPending = new Promise<void>((resolve) => {
        finishPreview = resolve;
    });
    globalThis.fetch = (async (
        input: string | URL | Request,
        init?: RequestInit,
    ) => {
        calls.push({
            path: String(input),
            body: JSON.parse(String(init?.body)),
        });
        await previewPending;
        return Response.json({
            report: {
                id: "report-1",
                description: "problem",
                bundle: {
                    runId: "run-1",
                    assignments: {
                        implementer: {
                            harness: "opencode",
                            model: "provider/model",
                        },
                    },
                    events: [{ message: "[REDACTED]" }],
                    truncated: false,
                },
            },
        });
    }) as typeof fetch;
    const client = new QueryClient({
        defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
        },
    });
    const ui = render(
        <QueryClientProvider client={client}>
            <ReportProblem runId="run-1" issue={4} />
        </QueryClientProvider>,
    );
    fireEvent.click(ui.getByRole("button", { name: "Report a problem" }));
    expect(ui.queryByRole("button", { name: "Fix in background" })).toBeNull();
    expect(calls).toHaveLength(0);
    fireEvent.click(ui.getByRole("button", { name: "Collect and preview" }));
    await waitFor(() =>
        expect((ui.getByRole("checkbox") as HTMLInputElement).disabled).toBe(
            true,
        ),
    );
    expect(
        (
            ui.getByLabelText(
                "What went wrong? (optional)",
            ) as HTMLTextAreaElement
        ).disabled,
    ).toBe(true);
    finishPreview();
    await waitFor(() =>
        expect(
            ui.getByRole("button", { name: "Fix in background" }),
        ).toBeTruthy(),
    );
    expect(calls[0]).toEqual({
        path: "/api/reports/preview",
        body: {
            runId: "run-1",
            issue: 4,
            description: "",
            includeTranscripts: false,
        },
    });
    expect((ui.getByRole("combobox") as HTMLSelectElement).value).toBe(
        "opencode",
    );
    expect(
        (ui.getByPlaceholderText("Harness default") as HTMLInputElement).value,
    ).toBe("provider/model");
    expect(
        (ui.getByLabelText("Diagnostic preview") as HTMLTextAreaElement).value,
    ).toContain("[REDACTED]");
    fireEvent.click(ui.getByRole("checkbox"));
    expect(ui.queryByRole("button", { name: "Fix in background" })).toBeNull();
    expect(calls).toHaveLength(1);
    client.clear();
});
test("Reports & fixes exposes the persisted result and upstream PR link", async () => {
    const { ReportsPage } = await import("../src/reports/reports.tsx");
    globalThis.fetch = (async (
        _input: string | URL | Request,
        _init?: RequestInit,
    ) =>
        Response.json({
            reports: [
                {
                    id: "one",
                    status: "pr-ready",
                    stage: "Pull request ready",
                    description: "fixed output",
                    bundle: { repository: "person/project", runId: "run-1" },
                    issueUrl: "https://github.com/beremaran/ralphie/issues/2",
                    prUrl: "https://github.com/beremaran/ralphie/pull/3",
                },
            ],
        })) as typeof fetch;
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const ui = render(
        <QueryClientProvider client={client}>
            <ReportsPage />
        </QueryClientProvider>,
    );
    await waitFor(() =>
        expect(
            ui.getByRole("link", { name: "Pull request" }).getAttribute("href"),
        ).toBe("https://github.com/beremaran/ralphie/pull/3"),
    );
    expect(ui.getByRole("status").textContent).toContain("Pull request ready");
    client.clear();
});