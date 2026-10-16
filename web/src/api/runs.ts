import { queryOptions } from "@tanstack/react-query";
import type { RunControlCommand } from "../projection/run-status.ts";
import type {
    RunEventsPage,
    RunResponse,
    RunsListResponse,
    RunView,
} from "../../../src/server/ports.ts";
import type { IndexedRecord } from "../projection/records.ts";
import type { SchedulingLimits } from "../projection/run-status.ts";
import { requestJson } from "./client.ts";
import { repositoryParams } from "./repositories.ts";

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

const repositoryPath = (repository: string): string => {
    const { owner, repo } = repositoryParams(repository);
    return `/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
};

/** One issue of `GET /api/repositories/:owner/:repo/queue`, in intake order. */
export type QueuePreviewIssue = {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly status: "eligible" | "blocked";
    readonly blockers: ReadonlyArray<{
        readonly number: number;
        readonly url: string;
    }>;
    readonly reason?: string;
};

/** What a run would pick up if it started now. Read-only: no sessions, no GitHub mutation. */
export const queuePreviewQuery = (repository: string) =>
    queryOptions({
        queryKey: ["queue", repository] as const,
        queryFn: async () =>
            (
                await requestJson<{
                    readonly issues: ReadonlyArray<QueuePreviewIssue>;
                }>(`${repositoryPath(repository)}/queue`)
            ).issues,
    });

/** The scheduling caps a run of the repository reads now. */
export const schedulingLimitsQuery = (repository: string) =>
    queryOptions({
        queryKey: ["limits", repository] as const,
        queryFn: () =>
            requestJson<SchedulingLimits>(
                `${repositoryPath(repository)}/limits`,
            ),
    });

/** Starts a run of the repository. Runs never start paused; this click is the confirmation. */
export const startRun = async (repository: string): Promise<RunView> =>
    (
        await requestJson<RunResponse>(`${repositoryPath(repository)}/runs`, {
            method: "POST",
        })
    ).run;

/** Sends Pause, Resume, Stop or End to a run. */
export const controlRun = async (
    runId: string,
    command: RunControlCommand,
): Promise<RunView> =>
    (
        await requestJson<RunResponse>(
            `/api/runs/${encodeURIComponent(runId)}/${command}`,
            { method: "POST" },
        )
    ).run;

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