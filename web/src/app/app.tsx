import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import type { AppRouter } from "./router.tsx";

/** Providers for the data cache and the router. Tests and `main.tsx` both mount this. */
export const App = ({
    router,
    queryClient,
}: {
    readonly router: AppRouter;
    readonly queryClient: QueryClient;
}) => (
    <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
    </QueryClientProvider>
);