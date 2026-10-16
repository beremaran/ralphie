import { queryOptions } from "@tanstack/react-query";
import type {
    RunEventsPage,
    RunsListResponse,
} from "../../../src/server/ports.ts";
import type { IndexedRecord } from "../projection/records.ts";
import { requestJson } from "./client.ts";

/** Query keys for run resources; live server changes invalidate them. */
export const runKeys = {
    /** Every run list; `list(repository)` is one repository's. */
    lists: ["runs"] as const,
    list: (repository: string) => ["runs", repository] as const,
    detail: (runId: string) => ["run", runId] as const,
    events: (runId: string) => ["run-events", runId] as const,
};

const PAGE = 1000;

/** Every persisted record of a run, read page by page from `/api/runs/:id/events`. */
export const readRunEvents = async (
    runId: string,
    pageSize = PAGE,
): Promise<IndexedRecord[]> => {
    const events: IndexedRecord[] = [];
    let from = 0;
    for (;;) {
        const page = await requestJson<RunEventsPage>(
            `/api/runs/${encodeURIComponent(runId)}/events?from=${from}&limit=${pageSize}`,
        );
        events.push(...page.events);
        if (page.next <= from) return events;
        from = page.next;
    }
};

/** A repository's runs, newest first; finished ones carry their summary. Owned by TanStack Query. */
export const runListQuery = (repository: string) =>
    queryOptions({
        queryKey: runKeys.list(repository),
        queryFn: async () =>
            (
                await requestJson<RunsListResponse>(
                    `/api/runs?repository=${encodeURIComponent(repository)}`,
                )
            ).runs,
    });

/** Deletes a finished run's history; the server refuses active and interrupted runs. */
export const deleteRun = async (runId: string): Promise<void> => {
    await requestJson<void>(`/api/runs/${encodeURIComponent(runId)}`, {
        method: "DELETE",
    });
};

/** A finished run's records for replay. Owned by TanStack Query. */
export const runEventsQuery = (runId: string) =>
    queryOptions({
        queryKey: runKeys.events(runId),
        queryFn: () => readRunEvents(runId),
    });