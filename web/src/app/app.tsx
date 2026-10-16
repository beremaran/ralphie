import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import type { LiveClient } from "../live/client.ts";
import { LiveContext } from "../live/hooks.ts";
import type { AppRouter } from "./router.tsx";

/** Providers for the data cache, the live connection and the router. Tests and `main.tsx` both mount this. */
export const App = ({
    router,
    queryClient,
    live,
}: {
    readonly router: AppRouter;
    readonly queryClient: QueryClient;
    /** The live stream; absent renders without one. */
    readonly live?: LiveClient;
}) => {
    const app = (
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>
    );
    return live === undefined ? (
        app
    ) : (
        <LiveContext.Provider value={live}>{app}</LiveContext.Provider>
    );
};