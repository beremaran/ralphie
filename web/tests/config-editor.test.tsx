import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import {
    act,
    cleanup,
    fireEvent,
    render,
    waitFor,
    within,
    type RenderResult,
} from "@testing-library/react";
import { App } from "../src/app/app.tsx";
import { createAppRouter } from "../src/app/router.tsx";
import type { ConfigSurfaceProps } from "../src/settings/surface.tsx";
import { ConfigSurfaceContext } from "../src/settings/surface.tsx";
import { repositoryList, stubApi } from "./support.ts";

afterEach(() => {
    cleanup();
    surface = undefined;
});

type Change = { path: string; scope: "next-run" | "next-issue" | "now" };

type Fake = {
    text: string;
    etag: string;
    /** Changes reported for a draft; the default is none. */
    changesFor?: (text: string) => Change[];
    /** Diagnostics reported for a draft; the default is valid. */
    diagnosticsFor?: (text: string) => Array<{ file: string; message: string }>;
    /** Outcome of a PUT; the default saves the draft under a new ETag. */
    save?: (request: Request, text: string) => Response;
    requests: Array<{ method: string; path: string; ifMatch: string | null }>;
};

/** The latest props the raw editor gave its surface; drafts arrive through `onChange`. */
let surface: ConfigSurfaceProps | undefined;

const FakeSurface = (props: ConfigSurfaceProps) => {
    surface = props;
    return (
        <>
            <textarea aria-label={props.label} readOnly value={props.value} />
            <output aria-label="Markers">
                {props.markers
                    .map((marker) => `${marker.line}:${marker.message}`)
                    .join("|")}
            </output>
        </>
    );
};

const serveRepositories = () => repositoryList([{ repository: "acme/one" }]);

/** Serves `/api/repositories` and one config document from the fake. */
const notFound = () =>
    Response.json(
        { error: { code: "not_found", message: "Unknown API endpoint." } },
        { status: 404 },
    );

const answerDocument = async (
    fake: Fake,
    request: Request,
    path: string,
): Promise<Response> => {
    fake.requests.push({
        method: request.method,
        path,
        ifMatch: request.headers.get("If-Match"),
    });
    if (request.method === "GET")
        return Response.json(
            { text: fake.text },
            { headers: { ETag: fake.etag } },
        );
    const { text } = (await request.json()) as { text: string };
    if (path.endsWith("/validate")) {
        const diagnostics = fake.diagnosticsFor?.(text) ?? [];
        return Response.json({
            valid: diagnostics.length === 0,
            diagnostics,
            changes: fake.changesFor?.(text) ?? [],
        });
    }
    if (fake.save !== undefined) return fake.save(request, text);
    fake.text = text;
    fake.etag = `"next-${fake.requests.length}"`;
    return Response.json(
        { text, changes: fake.changesFor?.(text) ?? [] },
        { headers: { ETag: fake.etag } },
    );
};

/** Serves `/api/repositories` and one config document from the fake. */
const serveConfig = (fake: Fake, file = "config") =>
    stubApi((request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/api/repositories")
            return Response.json({ repositories: serveRepositories() });
        const documentPath = `/api/config/${file}`;
        if (
            pathname !== documentPath &&
            pathname !== `${documentPath}/validate`
        )
            return notFound();
        return answerDocument(fake, request, pathname);
    });

const renderAt = (
    path: string,
): RenderResult & { router: ReturnType<typeof createAppRouter> } => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: [path] }),
        queryClient,
    });
    const view = render(
        <ConfigSurfaceContext.Provider value={FakeSurface}>
            <App router={router} queryClient={queryClient} />
        </ConfigSurfaceContext.Provider>,
    );
    return { ...view, router };
};

const editor = async (view: RenderResult) =>
    (await view.findByRole("textbox", {
        name: /YAML$/,
    })) as HTMLTextAreaElement;

/** Types a draft the way the surface does: through its `onChange` callback. */
const typeDraft = async (view: RenderResult, text: string) => {
    await editor(view);
    await act(async () => {
        surface?.onChange(text);
    });
};

const reviewButton = (view: RenderResult) =>
    view.getByRole("button", { name: "Review and save" }) as HTMLButtonElement;

const initial = "maxIssuesInFlight: 4\nworkspace: ~/.ralphie\n";

test("/settings loads config.yaml into the Raw tab, with Form and Raw tabs", async () => {
    const fake: Fake = { text: initial, etag: '"v1"', requests: [] };
    serveConfig(fake);
    const view = renderAt("/settings");
    const tabs = within(
        await view.findByRole("tablist", { name: "Settings editor" }),
    );
    expect(
        tabs.getByRole("tab", { name: "Raw" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(tabs.getByRole("tab", { name: "Form" })).toBeTruthy();
    expect(await editor(view)).toBeTruthy();
    expect((await editor(view)).value).toBe(initial);
    expect(fake.requests[0]).toMatchObject({
        method: "GET",
        path: "/api/config/config",
    });
    fireEvent.click(tabs.getByRole("tab", { name: "Form" }));
    expect(
        await view.findByText("The form editor arrives in the next slice."),
    ).toBeTruthy();
});

test("the repository settings route loads that repository's file", async () => {
    const fake: Fake = { text: "branch: main\n", etag: '"r1"', requests: [] };
    serveConfig(fake, "repos/acme/one");
    const view = renderAt("/repos/acme/one/settings");
    expect((await editor(view)).value).toBe("branch: main\n");
    expect(fake.requests[0]?.path).toBe("/api/config/repos/acme/one");
});

test("edits are validated after a pause and diagnostics show inline", async () => {
    const fake: Fake = {
        text: initial,
        etag: '"v1"',
        diagnosticsFor: (text) =>
            text.includes("maxIssuesInFlight: -1")
                ? [{ file: "config", message: "maxIssuesInFlight: Too small" }]
                : [],
        requests: [],
    };
    serveConfig(fake);
    const view = renderAt("/settings");
    await typeDraft(view, initial.replace("4", "-1"));
    const problems = await view.findByRole("list", {
        name: "Configuration problems",
    });
    expect(
        within(problems).getByText("maxIssuesInFlight: Too small"),
    ).toBeTruthy();
    const markers = view.getByLabelText("Markers").textContent ?? "";
    expect(markers).toContain("1:maxIssuesInFlight: Too small");
    expect(reviewButton(view).disabled).toBe(true);
    expect(
        fake.requests.some((request) => request.path.endsWith("/validate")),
    ).toBe(true);
});

test("review shows the diff, then saves with If-Match and reports when each key applies", async () => {
    const fake: Fake = {
        text: initial,
        etag: '"v1"',
        changesFor: (text) =>
            text.includes("maxIssuesInFlight: 2")
                ? [{ path: "maxIssuesInFlight", scope: "now" }]
                : [],
        requests: [],
    };
    serveConfig(fake);
    const view = renderAt("/settings");
    await typeDraft(view, initial.replace("4", "2"));
    await waitFor(() => expect(reviewButton(view).disabled).toBe(false));
    fireEvent.click(reviewButton(view));
    const dialog = await view.findByRole("dialog", { name: "Review changes" });
    expect(within(dialog).getByText("maxIssuesInFlight")).toBeTruthy();
    expect(within(dialog).getByLabelText("Diff").textContent).toContain(
        "- maxIssuesInFlight: 4",
    );
    expect(within(dialog).getByLabelText("Diff").textContent).toContain(
        "+ maxIssuesInFlight: 2",
    );
    fireEvent.click(
        within(dialog).getByRole("button", { name: "Save changes" }),
    );
    expect(await view.findByText("Saved.")).toBeTruthy();
    const put = fake.requests.find((request) => request.method === "PUT");
    expect(put?.ifMatch).toBe('"v1"');
    const saved = view
        .getByText("Saved.")
        .closest("[role=status]") as HTMLElement;
    expect(
        within(saved).getByText("Applies now", { exact: false }),
    ).toBeTruthy();
    expect(fake.text).toBe(initial.replace("4", "2"));
});

test("a 412 conflict offers to reload the document from the server", async () => {
    const fake: Fake = {
        text: initial,
        etag: '"v1"',
        changesFor: () => [],
        save: () =>
            Response.json(
                {
                    error: {
                        code: "conflict",
                        message: "The document changed.",
                    },
                },
                { status: 412 },
            ),
        requests: [],
    };
    serveConfig(fake);
    const view = renderAt("/settings");
    await typeDraft(view, initial.replace("4", "3"));
    await waitFor(() => expect(reviewButton(view).disabled).toBe(false));
    fireEvent.click(reviewButton(view));
    fireEvent.click(
        within(
            await view.findByRole("dialog", { name: "Review changes" }),
        ).getByRole("button", {
            name: "Save changes",
        }),
    );
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain(
        "The document changed since it was loaded",
    );
    // The server now holds different text; reloading shows it.
    fake.text = "maxIssuesInFlight: 9\n";
    fake.save = undefined;
    fireEvent.click(within(alert).getByRole("button", { name: "Reload" }));
    await waitFor(async () =>
        expect((await editor(view)).value).toBe("maxIssuesInFlight: 9\n"),
    );
});

test("a 422 from save shows its diagnostics and keeps the draft", async () => {
    const fake: Fake = {
        text: initial,
        etag: '"v1"',
        changesFor: () => [],
        save: () =>
            Response.json(
                {
                    error: {
                        code: "invalid_config",
                        message: "The configuration is invalid.",
                    },
                    valid: false,
                    changes: [],
                    diagnostics: [
                        { file: "config", message: "workspace: Required" },
                    ],
                },
                { status: 422 },
            ),
        requests: [],
    };
    serveConfig(fake);
    const view = renderAt("/settings");
    await typeDraft(view, initial.replace("4", "5"));
    await waitFor(() => expect(reviewButton(view).disabled).toBe(false));
    fireEvent.click(reviewButton(view));
    fireEvent.click(
        within(
            await view.findByRole("dialog", { name: "Review changes" }),
        ).getByRole("button", {
            name: "Save changes",
        }),
    );
    const problems = await view.findByRole("list", {
        name: "Configuration problems",
    });
    expect(within(problems).getByText("workspace: Required")).toBeTruthy();
    expect((await editor(view)).value).toBe(initial.replace("4", "5"));
    expect(reviewButton(view).disabled).toBe(true);
});

test("changing workspace warns before saving that Ralphie deletes run directories under it", async () => {
    const fake: Fake = {
        text: initial,
        etag: '"v1"',
        changesFor: (text) =>
            text.includes("workspace: /srv/other")
                ? [{ path: "workspace", scope: "next-run" }]
                : [],
        requests: [],
    };
    serveConfig(fake);
    const view = renderAt("/settings");
    await typeDraft(view, initial.replace("~/.ralphie", "/srv/other"));
    await waitFor(() => expect(reviewButton(view).disabled).toBe(false));
    fireEvent.click(reviewButton(view));
    const dialog = await view.findByRole("dialog", { name: "Review changes" });
    expect(within(dialog).getByRole("alert").textContent).toContain(
        "Ralphie deletes run directories under the workspace",
    );
    expect(
        within(dialog).getByText("Applies on the next run", { exact: false }),
    ).toBeTruthy();
});