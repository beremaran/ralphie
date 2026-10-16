import { useContext, useEffect, useMemo, useRef } from "react";
import { Toaster, toast } from "sonner";
import { LiveContext } from "../live/hooks.ts";
import type { LiveState } from "../live/client.ts";
import { useStore } from "../live/store.ts";
import type { ServerStatus } from "../projection/server-status.ts";

const PREFIX = "⚠ ";

const selectServer = (state: LiveState) => state.server;

type Stall = {
    readonly id: string;
    readonly runId: string;
    readonly key: string;
};

const stallsIn = (server: ServerStatus): Stall[] =>
    Object.entries(server.stalls).flatMap(([runId, keys]) =>
        keys.map((key) => ({ id: `${runId}:${key}`, runId, key })),
    );

const describeStall = (key: string): string =>
    key === "config"
        ? "The whole run is held until the configuration fault clears."
        : `Issue #${key} is held until the fault clears.`;

/** Prefixes the document title with `⚠` while any run is stalled. */
const useStalledTitle = (stalled: boolean): void => {
    useEffect(() => {
        const base = document.title.startsWith(PREFIX)
            ? document.title.slice(PREFIX.length)
            : document.title;
        document.title = stalled ? `${PREFIX}${base}` : base;
        return () => {
            document.title = base;
        };
    }, [stalled]);
};

/** Raises one toast per stall as it starts. */
const useStallToasts = (server: ServerStatus, stalls: Stall[]): void => {
    const seen = useRef(new Set<string>());
    useEffect(() => {
        const current = new Set(stalls.map(({ id }) => id));
        for (const stall of stalls) {
            if (seen.current.has(stall.id)) continue;
            const repository = server.runs[stall.runId]?.repository ?? "A run";
            toast.warning(`${repository} stalled`, {
                id: stall.id,
                description: describeStall(stall.key),
            });
        }
        seen.current = current;
    }, [server, stalls]);
};

/**
 * Stall attention beyond the rail badge and the banner: a `⚠` title prefix
 * while any run is stalled, and a toast when a stall starts. Mount once.
 */
export const StallAttention = () => {
    const server = useStore(useContext(LiveContext).store, selectServer);
    const stalls = useMemo(() => stallsIn(server), [server]);
    useStalledTitle(stalls.length > 0);
    useStallToasts(server, stalls);
    return <Toaster position="bottom-right" />;
};