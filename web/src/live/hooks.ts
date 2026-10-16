import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo } from "react";
import type { RunView } from "../../../src/server/ports.ts";
import { runEventsQuery } from "../api/runs.ts";
import type { IndexedRecord } from "../projection/records.ts";
import { projectRecords, type RunProjection } from "../projection/run.ts";
import {
    openRunFor,
    type RepositoryStatus,
    repositoryStatus,
} from "../projection/server-status.ts";
import {
    type LiveClient,
    type LiveState,
    offlineLiveClient,
} from "./client.ts";
import { useStore } from "./store.ts";

/** The live client; without a provider, an offline one (no server status, no records). */
export const LiveContext = createContext<LiveClient>(offlineLiveClient());

const selectServer = (state: LiveState) => state.server;
const selectRunId = (state: LiveState) => state.runId;
const selectRun = (state: LiveState) => state.run;

/** The rail's dot and `stalled` badge for a repository, live. */
export const useRepositoryStatus = (
    repository: string,
): RepositoryStatus | undefined => {
    const server = useStore(useContext(LiveContext).store, selectServer);
    return useMemo(
        () => repositoryStatus(server, repository),
        [server, repository],
    );
};

/** The repository's live or interrupted run, as the server reports it. */
export const useOpenRun = (repository: string): RunView | undefined => {
    const server = useStore(useContext(LiveContext).store, selectServer);
    return useMemo(() => openRunFor(server, repository), [server, repository]);
};

/** Streams `runId`'s records while mounted and returns its projection once streaming. */
export const useLiveRun = (
    runId: string | undefined,
): RunProjection | undefined => {
    const live = useContext(LiveContext);
    useEffect(() => {
        live.view(runId);
        return () => live.view(undefined);
    }, [live, runId]);
    const viewed = useStore(live.store, selectRunId);
    const run = useStore(live.store, selectRun);
    return runId !== undefined && viewed === runId ? run : undefined;
};

const project = (events: ReadonlyArray<IndexedRecord>): RunProjection =>
    projectRecords(events);

/** A past run's projection, replayed from its paged records. */
export const useRunReplay = (runId: string) =>
    useQuery({ ...runEventsQuery(runId), select: project });