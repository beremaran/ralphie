import { useQuery } from "@tanstack/react-query";
import { Outlet } from "@tanstack/react-router";
import { ApiError } from "../api/client.ts";
import { repositoriesQuery } from "../api/repositories.ts";
import { StallAttention } from "../run/stall-attention.tsx";
import { RepositoryRail } from "./repository-rail.tsx";
import { UnauthorizedView } from "./unauthorized.tsx";

/** Root layout: the repository rail beside the active route. */
export const Shell = () => {
    const query = useQuery(repositoriesQuery);
    if (query.error instanceof ApiError && query.error.status === 401)
        return <UnauthorizedView />;
    const status = query.isError
        ? "error"
        : query.data === undefined
          ? "pending"
          : "ready";
    return (
        <div className="flex h-dvh overflow-hidden bg-background text-sm text-foreground">
            <RepositoryRail repositories={query.data} status={status} />
            <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
                <Outlet />
            </main>
            <StallAttention />
        </div>
    );
};