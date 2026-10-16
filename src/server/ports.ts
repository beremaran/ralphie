/** Static browser assets, isolated from routing and authentication. */
export type BrowserAssets = {
    readonly read: (path: string) => Promise<Response | undefined>;
};

export type ServerOptions = {
    readonly host: string;
    readonly port: number;
    readonly token: string;
    readonly api?: (request: Request) => Promise<Response | undefined>;
};

/** A bound local server. Its public URL never contains the launch token. */
export type RunningServer = {
    readonly url: string;
    readonly port: number;
    readonly stop: () => Promise<void>;
};

/** Where a run is in its controls while it is live in this server. */
export type RunPhase = "running" | "paused" | "stopping" | "ended";

/**
 * A run's status as the API reports it. `active` only while the run is live
 * in this server; a saved run left `active` by a dead process reads as
 * `interrupted`, and `complete` covers finished and ended runs.
 */
export type RunStatus = "active" | "interrupted" | "complete" | "unknown";

/** One run in `/api/runs` responses and run change events. */
export type RunView = {
    readonly runId: string;
    readonly repository: string;
    readonly status: RunStatus;
    readonly live: boolean;
    /** Present only while the run is live. */
    readonly phase?: RunPhase;
    readonly stopRequested: boolean;
    /** Epoch milliseconds of the run's last state update. */
    readonly updatedAt: number;
};

/** `/api/runs/:id`: the run plus a summary of its saved state. */
export type RunDetailView = RunView & {
    readonly runOutcome?: { readonly kind: string; readonly reason?: string };
    readonly progress?: {
        readonly pendingIssues: number;
        readonly completedIssues: number;
        readonly inFlight: ReadonlyArray<{
            readonly issueNumber: number;
            readonly stage: string;
        }>;
        readonly outcomes: ReadonlyArray<{
            readonly issueNumber: number;
            readonly kind: string;
        }>;
    };
    /** Why the saved state cannot be read, when it cannot. */
    readonly unreadable?: string;
};

/** One page of `/api/runs/:id/events`, indexed by line in `events.jsonl`. */
export type RunEventsPage = {
    readonly from: number;
    /** The index to request next. */
    readonly next: number;
    readonly events: ReadonlyArray<{
        readonly index: number;
        readonly record: unknown;
    }>;
};

/**
 * A server-level change, carried on `/api/stream` to every client. `run`
 * covers status and phase; `stall` reports a stall the moment it starts or clears.
 */
export type ServerChange =
    | { readonly type: "run"; readonly run: RunView }
    | { readonly type: "interrupted"; readonly runs: ReadonlyArray<RunView> }
    | { readonly type: "repositories" }
    | {
          readonly type: "stall";
          readonly runId: string;
          readonly repository: string;
          readonly message: string;
      }
    | { readonly type: "server-stopping" };

/** Reads one run's persisted records as `events.jsonl` text, or undefined when there is none. */
export type RunEventSource = {
    readonly read: (
        repository: string,
        runId: string,
    ) => Promise<string | undefined>;
};
/** Token totals summed over a run's `usage` session events; `costUsd` only when one was reported. */
export type UsageTotal = {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly costUsd?: number;
};

/**
 * What the History tab shows for a finished run. The outcome and counts come
 * from the saved state and are absent when it cannot be read; `startedAt` is
 * the first record's timestamp and `endedAt` the state's last update.
 */
export type RunSummary = {
    readonly outcome?: {
        readonly kind: "drained" | "stopped" | "ended";
        readonly reason?: string;
    };
    readonly startedAt?: string;
    readonly endedAt?: string;
    /** Issues completed with a pushed commit; awaiting-merge issues are counted apart. */
    readonly delivered?: number;
    readonly awaitingMerge?: number;
    readonly handOffs?: number;
    readonly usage: UsageTotal;
};

/** One `/api/runs` entry: a finished (`complete`) run also carries its summary. */
export type RunListEntry = RunView & { readonly summary?: RunSummary };

/** Response bodies of the runs API, as plain types shared with the browser. */
export type RunsListResponse = { readonly runs: ReadonlyArray<RunListEntry> };
export type RunResponse = { readonly run: RunView };
export type RunDetailResponse = { readonly run: RunDetailView };