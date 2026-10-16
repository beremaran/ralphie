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
import { App } from "../src/app/app.tsx";
import { createAppRouter } from "../src/app/router.tsx";
import { repositoryList, stubApi } from "./support.ts";

// Hooks registered in a shared module bind to whichever file loads it first, so each file cleans up.
afterEach(cleanup);

const renderAt = (path: string) => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: [path] }),
        queryClient,
    });
    const view = render(<App router={router} queryClient={queryClient} />);
    return { ...view, router };
};

const errorBody = (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status });

type Recorded = { method: string; path: string; body: unknown };

type TrackingFake = {
    tracked: Array<string>;
    canonical?: (slug: string) => string;
    track?: (slug: string) => Response | undefined;
    untrack?: (slug: string) => Response | undefined;
};

const track = (input: TrackingFake, body: unknown): Response => {
    const requested = (body as { repository: string }).repository;
    const refused = input.track?.(requested);
    if (refused !== undefined) return refused;
    const slug = input.canonical?.(requested) ?? requested;
    input.tracked.push(slug);
    return Response.json(
        { repository: slug, file: `repos/${slug}` },
        { status: 201 },
    );
};

const untrack = (input: TrackingFake, slug: string): Response => {
    const refused = input.untrack?.(slug);
    if (refused !== undefined) return refused;
    input.tracked.splice(input.tracked.indexOf(slug), 1);
    return new Response(null, { status: 204 });
};

const answer = (
    input: TrackingFake,
    method: string,
    path: string,
    body: unknown,
): Response => {
    if (path === "/api/repositories" && method === "GET")
        return Response.json({
            repositories: repositoryList(
                input.tracked.map((repository) => ({ repository })),
            ),
        });
    if (path === "/api/repositories" && method === "POST")
        return track(input, body);
    const match = /^\/api\/repositories\/([^/]+\/[^/]+)$/.exec(path);
    if (match !== null && method === "DELETE") return untrack(input, match[1]!);
    return errorBody(404, "not_found", "Unknown API endpoint.");
};

/** A stateful `/api/repositories` fake: tracking adds a file and untracking removes it. */
const serveTracking = (input: TrackingFake) => {
    const requests: Array<Recorded> = [];
    stubApi(async (request) => {
        const path = decodeURIComponent(new URL(request.url).pathname);
        const body: unknown = await request.json().catch(() => undefined);
        requests.push({ method: request.method, path, body });
        return answer(input, request.method, path, body);
    });
    return requests;
};

const mutations = (requests: ReadonlyArray<Recorded>) =>
    requests.filter((request) => request.method !== "GET");

const addRepository = async (
    view: ReturnType<typeof renderAt>,
    slug: string,
) => {
    const field = await view.findByLabelText("Repository");
    fireEvent.change(field, { target: { value: slug } });
    fireEvent.click(view.getByRole("button", { name: "Add repository" }));
};

test("/repos/new tracks the repository under GitHub's casing and opens its Settings tab", async () => {
    const tracked: Array<string> = [];
    const requests = serveTracking({
        tracked,
        canonical: () => "Acme/Widget",
    });
    const view = renderAt("/repos/new");
    await addRepository(view, "acme/widget");
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe(
            "/repos/Acme/Widget/settings",
        ),
    );
    expect(mutations(requests)).toEqual([
        {
            method: "POST",
            path: "/api/repositories",
            body: { repository: "acme/widget" },
        },
    ]);
    const rail = within(
        await view.findByRole("navigation", { name: "Repositories" }),
    );
    expect(
        await rail.findByRole("link", { name: /Acme\/Widget/ }),
    ).toBeTruthy();
});

test("/repos/new trims the slug and shows the server's refusal without leaving the page", async () => {
    const requests = serveTracking({
        tracked: ["acme/one"],
        track: () =>
            errorBody(
                409,
                "already_tracked",
                "That repository is already tracked.",
            ),
    });
    const view = renderAt("/repos/new");
    await addRepository(view, "  acme/one  ");
    expect(
        (await view.findByRole("alert")).textContent?.includes(
            "That repository is already tracked.",
        ),
    ).toBe(true);
    expect(view.router.state.location.pathname).toBe("/repos/new");
    expect(mutations(requests)[0]?.body).toEqual({ repository: "acme/one" });
});

test("/repos/new does not submit an empty slug", async () => {
    const requests = serveTracking({ tracked: [] });
    const view = renderAt("/repos/new");
    await addRepository(view, "   ");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mutations(requests)).toEqual([]);
    expect(view.router.state.location.pathname).toBe("/repos/new");
});

const openUntrack = async (view: ReturnType<typeof renderAt>) => {
    const header = await view.findByRole("banner");
    fireEvent.click(within(header).getByRole("button", { name: "Untrack" }));
    return within(await view.findByRole("dialog"));
};

test("Untrack asks first, says run history and GitHub are left alone, and cancelling deletes nothing", async () => {
    const requests = serveTracking({ tracked: ["acme/one"] });
    const view = renderAt("/repos/acme/one");
    const dialog = await openUntrack(view);
    const text = (await view.findByRole("dialog")).textContent ?? "";
    expect(text).toContain("acme/one");
    expect(text).toMatch(/run history/i);
    expect(text).toMatch(/GitHub/);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());
    expect(mutations(requests)).toEqual([]);
});

test("confirming Untrack deletes the repository file and leaves its page", async () => {
    const requests = serveTracking({ tracked: ["acme/one", "acme/two"] });
    const view = renderAt("/repos/acme/one/settings");
    const dialog = await openUntrack(view);
    fireEvent.click(dialog.getByRole("button", { name: "Untrack acme/one" }));
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe("/repos/acme/two"),
    );
    expect(mutations(requests)).toEqual([
        {
            method: "DELETE",
            path: "/api/repositories/acme/one",
            body: undefined,
        },
    ]);
    const rail = within(
        await view.findByRole("navigation", { name: "Repositories" }),
    );
    await waitFor(() =>
        expect(rail.queryByRole("link", { name: /acme\/one/ })).toBeNull(),
    );
});

test("untracking the last repository shows the empty state", async () => {
    serveTracking({ tracked: ["acme/one"] });
    const view = renderAt("/repos/acme/one");
    const dialog = await openUntrack(view);
    fireEvent.click(dialog.getByRole("button", { name: "Untrack acme/one" }));
    expect(await view.findByText("No repositories tracked yet.")).toBeTruthy();
    expect(view.router.state.location.pathname).toBe("/");
});

test("the 409 for an active or interrupted run is shown and the repository stays", async () => {
    const message =
        "The repository has an active or interrupted run. End it before untracking.";
    serveTracking({
        tracked: ["acme/one"],
        untrack: () => errorBody(409, "run_unfinished", message),
    });
    const view = renderAt("/repos/acme/one");
    const dialog = await openUntrack(view);
    fireEvent.click(dialog.getByRole("button", { name: "Untrack acme/one" }));
    expect((await dialog.findByRole("alert")).textContent).toContain(message);
    expect(view.router.state.location.pathname).toBe("/repos/acme/one");
});