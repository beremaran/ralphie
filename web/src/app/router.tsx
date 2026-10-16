import { ReportsPage } from "../reports/reports.tsx";
import type { QueryClient } from "@tanstack/react-query";
import {
    createMemoryHistory,
    createRootRouteWithContext,
    createRoute,
    createRouter,
    lazyRouteComponent,
    redirect,
    type RouterHistory,
} from "@tanstack/react-router";
import { repositoriesQuery, repositoryParams } from "../api/repositories.ts";
import { Shell } from "./shell.tsx";
import { AddRepositoryPage } from "./add-repository.tsx";
import {
    HistoryTab,
    HomePage,
    NotFoundPage,
    PastRunPage,
    RunTab,
} from "./pages.tsx";
import { RepositoryLayout } from "./repository-layout.tsx";

export type RouterContext = { readonly queryClient: QueryClient };

// Route tree from the UI information-architecture decision (#796). Keep it in sync with that page.
const rootRoute = createRootRouteWithContext<RouterContext>()({
    component: Shell,
    notFoundComponent: NotFoundPage,
});

const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    beforeLoad: async ({ context }) => {
        const repositories = await context.queryClient
            .ensureQueryData(repositoriesQuery)
            .catch(() => undefined);
        const first = repositories?.[0];
        if (first !== undefined)
            throw redirect({
                to: "/repos/$owner/$repo",
                params: repositoryParams(first.repository),
            });
    },
    component: HomePage,
});

const addRepositoryRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/repos/new",
    component: AddRepositoryPage,
});

// Pathless layout: the repository header and tabs wrap every per-repository route.
const repositoryLayoutRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "repository",
    component: RepositoryLayout,
});

const runRoute = createRoute({
    getParentRoute: () => repositoryLayoutRoute,
    path: "/repos/$owner/$repo",
    component: RunTab,
});

const runIssueRoute = createRoute({
    getParentRoute: () => repositoryLayoutRoute,
    path: "/repos/$owner/$repo/issues/$n",
    component: RunTab,
});

const historyRoute = createRoute({
    getParentRoute: () => repositoryLayoutRoute,
    path: "/repos/$owner/$repo/history",
    component: HistoryTab,
});

const pastRunRoute = createRoute({
    getParentRoute: () => repositoryLayoutRoute,
    path: "/repos/$owner/$repo/history/$runId",
    component: PastRunPage,
});

const pastRunIssueRoute = createRoute({
    getParentRoute: () => repositoryLayoutRoute,
    path: "/repos/$owner/$repo/history/$runId/issues/$n",
    component: PastRunPage,
});

const repositorySettingsRoute = createRoute({
    getParentRoute: () => repositoryLayoutRoute,
    path: "/repos/$owner/$repo/settings",
    component: lazyRouteComponent(
        () => import("../settings/settings-pages.tsx"),
        "RepositorySettingsRoute",
    ),
});

const globalSettingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: lazyRouteComponent(
        () => import("../settings/settings-pages.tsx"),
        "GlobalSettingsRoute",
    ),
});

const reportsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/reports",
    component: ReportsPage,
});

const routeTree = rootRoute.addChildren([
    reportsRoute,
    homeRoute,
    addRepositoryRoute,
    repositoryLayoutRoute.addChildren([
        runRoute,
        runIssueRoute,
        historyRoute,
        pastRunRoute,
        pastRunIssueRoute,
        repositorySettingsRoute,
    ]),
    globalSettingsRoute,
]);

export const createAppRouter = (input: {
    readonly history?: RouterHistory;
    readonly queryClient: QueryClient;
}) =>
    createRouter({
        routeTree,
        history:
            input.history ?? createMemoryHistory({ initialEntries: ["/"] }),
        context: { queryClient: input.queryClient },
    });

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
    interface Register {
        router: AppRouter;
    }
}