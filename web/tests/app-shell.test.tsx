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

const serveRepositories = (repositories: ReturnType<typeof repositoryList>) =>
    stubApi((request) => {
        if (new URL(request.url).pathname === "/api/repositories")
            return Response.json({ repositories });
        return Response.json(
            { error: { code: "not_found", message: "Unknown API endpoint." } },
            { status: 404 },
        );
    });

const rail = async (view: ReturnType<typeof renderAt>) =>
    within(await view.findByRole("navigation", { name: "Repositories" }));

test("the rail lists tracked repositories and flags invalid configuration", async () => {
    serveRepositories(
        repositoryList([
            { repository: "acme/one" },
            { repository: "acme/two", invalid: true },
        ]),
    );
    const view = renderAt("/repos/acme/one");
    const nav = await rail(view);
    const one = await nav.findByRole("link", { name: /acme\/one/ });
    const two = nav.getByRole("link", { name: /acme\/two/ });
    expect(
        within(one).queryByRole("img", { name: "Invalid configuration" }),
    ).toBeNull();
    expect(
        within(two).getByRole("img", { name: "Invalid configuration" }),
    ).toBeTruthy();
});

test("the rail ends with Add repository under the list and Global settings at the bottom", async () => {
    serveRepositories(
        repositoryList([
            { repository: "acme/one" },
            { repository: "acme/two" },
        ]),
    );
    const view = renderAt("/repos/acme/one");
    const nav = await rail(view);
    const last = await nav.findByRole("link", { name: /acme\/two/ });
    const add = nav.getByRole("link", { name: "+ Add repository" });
    const global = nav.getByRole("link", { name: "Global settings" });
    expect(
        last.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
        add.compareDocumentPosition(global) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(add.getAttribute("href")).toBe("/repos/new");
    expect(global.getAttribute("href")).toBe("/settings");
});

test("/ opens the first tracked repository", async () => {
    serveRepositories(
        repositoryList([
            { repository: "acme/two" },
            { repository: "acme/one" },
        ]),
    );
    const view = renderAt("/");
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe("/repos/acme/two"),
    );
});

test("/ shows an empty state when nothing is tracked", async () => {
    serveRepositories([]);
    const view = renderAt("/");
    expect(await view.findByText("No repositories tracked yet.")).toBeTruthy();
    expect(view.router.state.location.pathname).toBe("/");
});

test("the repository tabs switch pages and the rail marks the open repository", async () => {
    serveRepositories(repositoryList([{ repository: "acme/one" }]));
    const view = renderAt("/repos/acme/one");
    const tabs = within(
        await view.findByRole("navigation", { name: "Repository tabs" }),
    );
    expect(
        tabs.getByRole("link", { name: "Run" }).getAttribute("aria-current"),
    ).toBe("page");
    fireEvent.click(tabs.getByRole("link", { name: "History" }));
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe(
            "/repos/acme/one/history",
        ),
    );
    // This fake serves no run list, so the History tab reports it.
    expect(await view.findByText("Could not load run history.")).toBeTruthy();
    expect(
        tabs
            .getByRole("link", { name: "History" })
            .getAttribute("aria-current"),
    ).toBe("page");
    expect(
        (await rail(view))
            .getByRole("link", { name: /acme\/one/ })
            .getAttribute("aria-current"),
    ).toBe("page");
    fireEvent.click(tabs.getByRole("link", { name: "Settings" }));
    await waitFor(() =>
        expect(view.router.state.location.pathname).toBe(
            "/repos/acme/one/settings",
        ),
    );
});

test("an issue URL keeps the Run tab active", async () => {
    serveRepositories(repositoryList([{ repository: "acme/one" }]));
    const view = renderAt("/repos/acme/one/issues/7");
    const tabs = within(
        await view.findByRole("navigation", { name: "Repository tabs" }),
    );
    expect(
        tabs.getByRole("link", { name: "Run" }).getAttribute("aria-current"),
    ).toBe("page");
});

test("the route tree is exactly the information-architecture tree", () => {
    const queryClient = new QueryClient();
    const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: ["/"] }),
        queryClient,
    });
    expect(Object.keys(router.routesByPath).sort()).toEqual(
        [
            "/",
            "/repos/new",
            "/repos/$owner/$repo",
            "/repos/$owner/$repo/issues/$n",
            "/repos/$owner/$repo/history",
            "/repos/$owner/$repo/history/$runId",
            "/repos/$owner/$repo/history/$runId/issues/$n",
            "/repos/$owner/$repo/settings",
            "/settings",
        ].sort(),
    );
});

test("a 401 response replaces the shell with the launch URL view", async () => {
    stubApi(() => new Response("<!doctype html>", { status: 401 }));
    const view = renderAt("/repos/acme/one");
    expect(
        await view.findByText(/Open the launch URL printed in the terminal/),
    ).toBeTruthy();
});