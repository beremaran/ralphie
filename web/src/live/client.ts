import type { QueryClient } from "@tanstack/react-query";
import type { ServerChange } from "../../../src/server/ports.ts";
import { repositoriesQuery } from "../api/repositories.ts";
import { runKeys } from "../api/runs.ts";
import {
    type EventSourceLike,
    type LiveStream,
    openLiveStream,
} from "../api/stream.ts";
import type { IndexedRecord } from "../projection/records.ts";
import {
    applyRecord,
    emptyProjection,
    type RunProjection,
} from "../projection/run.ts";
import {
    applyServerChange,
    emptyServerStatus,
    type ServerStatus,
} from "../projection/server-status.ts";
import { createStore, type StoreApi } from "./store.ts";

export type LiveState = {
    readonly server: ServerStatus;
    /** The run whose records stream into `run`; absent when none is viewed. */
    readonly runId?: string;
    readonly run: RunProjection;
};

/** The browser's one live connection: server status for every page, records for the viewed run. */
export type LiveClient = {
    readonly store: StoreApi<LiveState>;
    /** Streams `runId`'s records into the store, or none; reconnects only on a change. */
    readonly view: (runId: string | undefined) => void;
    readonly close: () => void;
};

const initialState = (): LiveState => ({
    server: emptyServerStatus(),
    run: emptyProjection(),
});

/** The query keys whose resources a server change may have changed. */
const staleKeys = (change: ServerChange): ReadonlyArray<readonly unknown[]> => {
    switch (change.type) {
        case "run":
            return [
                runKeys.list(change.run.repository),
                runKeys.detail(change.run.runId),
            ];
        case "interrupted":
            return [runKeys.lists];
        case "repositories":
            return [repositoriesQuery.queryKey];
        default:
            return [];
    }
};

export const createLiveClient = (input: {
    readonly queryClient: QueryClient;
    readonly connect?: (url: string) => EventSourceLike;
}): LiveClient => {
    const store = createStore<LiveState>(() => initialState());
    let stream: LiveStream | undefined;
    let generation = 0;

    const onServerChange = (change: ServerChange): void => {
        store.setState(
            (state) => ({
                ...state,
                server: applyServerChange(state.server, change),
            }),
            true,
        );
        for (const queryKey of staleKeys(change))
            void input.queryClient.invalidateQueries({ queryKey });
    };

    const connect = (runId: string | undefined): void => {
        generation += 1;
        const current = generation;
        stream?.close();
        const onRecord = (record: IndexedRecord): void => {
            if (current !== generation) return;
            store.setState(
                (state) => ({ ...state, run: applyRecord(state.run, record) }),
                true,
            );
        };
        stream = openLiveStream({
            ...(runId === undefined ? {} : { runId }),
            onRecord,
            onServerChange: (change) => {
                if (current === generation) onServerChange(change);
            },
            ...(input.connect === undefined ? {} : { connect: input.connect }),
        });
    };

    const view = (runId: string | undefined): void => {
        if (runId === store.getState().runId) return;
        // Replaces the whole state, so clearing the view drops the run id too.
        store.setState(
            (state) => ({
                server: state.server,
                ...(runId === undefined ? {} : { runId }),
                run: emptyProjection(),
            }),
            true,
        );
        connect(runId);
    };

    connect(undefined);
    return {
        store,
        view,
        close: () => {
            generation += 1;
            stream?.close();
        },
    };
};

/** A client with no connection, for a render without a server (tests, the unauthorized view). */
export const offlineLiveClient = (): LiveClient => {
    const store = createStore<LiveState>(() => initialState());
    return { store, view: () => {}, close: () => {} };
};