import type { HarnessName } from "../harness/ports.ts";

export type ReportStatus =
    | "draft"
    | "queued"
    | "running"
    | "reported"
    | "pr-ready"
    | "failed"
    | "interrupted";
export type DiagnosticBundle = {
    readonly version: string;
    readonly commit: string;
    readonly repository: string;
    readonly runId: string;
    readonly issue?: number;
    readonly includeTranscripts: boolean;
    readonly assignments?: Readonly<
        Record<
            string,
            {
                readonly harness: string;
                readonly model?: string;
                readonly effort?: string;
            }
        >
    >;
    readonly summary: unknown;
    readonly events: readonly unknown[];
    readonly truncated: boolean;
};
export type ProblemReport = {
    readonly id: string;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly status: ReportStatus;
    readonly stage: string;
    readonly description: string;
    readonly bundle: DiagnosticBundle;
    readonly action?: "report" | "fix";
    readonly harness?: HarnessName;
    readonly model?: string;
    readonly issueUrl?: string;
    readonly issueNumber?: number;
    readonly prUrl?: string;
    readonly failure?: string;
};
export type ReportStore = {
    readonly list: () => Promise<readonly ProblemReport[]>;
    readonly read: (id: string) => Promise<ProblemReport | undefined>;
    readonly save: (report: ProblemReport) => Promise<void>;
};
export type ReportTracker = {
    readonly issue: (
        report: ProblemReport,
    ) => Promise<{ readonly number: number; readonly url: string }>;
    readonly destination: () => Promise<{
        readonly owner: string;
        readonly pushUrl: string;
        readonly base: string;
    }>;
    readonly pullRequest: (input: {
        readonly report: ProblemReport;
        readonly owner: string;
        readonly branch: string;
        readonly base: string;
        readonly summary: string;
    }) => Promise<string>;
};
export type ReportWorkspace = {
    /** Stage and read the full candidate patch, including new and deleted files. */
    readonly reviewDiff: (
        directory: string,
        signal: AbortSignal,
    ) => Promise<string>;
    readonly assertUncommitted: (
        directory: string,
        signal: AbortSignal,
    ) => Promise<void>;
    readonly prepare: (
        id: string,
        base: string,
        signal: AbortSignal,
    ) => Promise<{ readonly directory: string; readonly branch: string }>;
    readonly verify: (directory: string, signal: AbortSignal) => Promise<void>;
    readonly publish: (input: {
        readonly directory: string;
        readonly branch: string;
        readonly pushUrl: string;
        readonly signal: AbortSignal;
    }) => Promise<void>;
};
export type RepairSession = (input: {
    readonly report: ProblemReport;
    readonly directory: string;
    readonly signal: AbortSignal;
}) => Promise<string>;