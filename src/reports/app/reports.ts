import type { Clock, IdGenerator } from "../../run/ports.ts";
import type { HarnessName } from "../../harness/ports.ts";
import type {
    DiagnosticBundle,
    ProblemReport,
    RepairSession,
    ReportStore,
    ReportTracker,
    ReportWorkspace,
} from "../ports.ts";
import { errorMessage } from "../../shared/error.ts";
import { redactDiagnostics } from "./diagnostics.ts";

export const makeProblemReports = (deps: {
    readonly store: ReportStore;
    readonly tracker: ReportTracker;
    readonly workspace: ReportWorkspace;
    readonly session: RepairSession;
    readonly clock: Clock;
    readonly ids: IdGenerator;
    readonly notify?: (message: string) => void;
}) => {
    let tail = Promise.resolve();
    let stopping = false;
    const starting = new Map<string, Promise<ProblemReport>>();
    const abort = new AbortController();
    const save = async (
        report: ProblemReport,
        update: Partial<ProblemReport>,
    ): Promise<ProblemReport> => {
        const next = {
            ...report,
            ...update,
            updatedAt: deps.clock.now().toISOString(),
        };
        await deps.store.save(next);
        return next;
    };
    const execute = async (initial: ProblemReport): Promise<void> => {
        let report = initial;
        try {
            if (abort.signal.aborted)
                throw new Error("Server stopped before the report started.");
            report = await save(report, {
                status: "running",
                stage: "Creating issue",
            });
            const issue = await deps.tracker.issue(report);
            report = await save(report, {
                issueUrl: issue.url,
                issueNumber: issue.number,
            });
            if (report.action !== "fix") {
                await save(report, {
                    status: "reported",
                    stage: "Issue created",
                });
                return;
            }
            report = await save(report, { stage: "Preparing source and fork" });
            const destination = await deps.tracker.destination();
            const work = await deps.workspace.prepare(
                report.id,
                destination.base,
                abort.signal,
            );
            report = await save(report, { stage: "Implementing repair" });
            const summary = await deps.session({
                report,
                directory: work.directory,
                signal: abort.signal,
            });
            report = await save(report, { stage: "Running checks" });
            await deps.workspace.verify(work.directory, abort.signal);
            report = await save(report, { stage: "Publishing repair" });
            await deps.workspace.publish({
                ...work,
                pushUrl: destination.pushUrl,
                signal: abort.signal,
            });
            const prUrl = await deps.tracker.pullRequest({
                report,
                ...destination,
                branch: work.branch,
                summary,
            });
            await save(report, {
                status: "pr-ready",
                stage: "Pull request ready",
                prUrl,
            });
        } catch (error) {
            await save(report, {
                status: abort.signal.aborted ? "interrupted" : "failed",
                stage: "Repair stopped",
                failure: redactDiagnostics(errorMessage(error)).slice(-4000),
            });
        }
    };
    const start = (
        id: string,
        input: {
            readonly action: "report" | "fix";
            readonly harness?: HarnessName;
            readonly model?: string;
        },
    ): Promise<ProblemReport> => {
        const pending = starting.get(id);
        if (pending !== undefined) return pending;
        const task = enqueue(id, input).finally(() => starting.delete(id));
        starting.set(id, task);
        return task;
    };
    const enqueue = async (
        id: string,
        input: {
            readonly action: "report" | "fix";
            readonly harness?: HarnessName;
            readonly model?: string;
        },
    ): Promise<ProblemReport> => {
        if (stopping) throw new Error("Server is stopping.");
        const report = await deps.store.read(id);
        if (report === undefined) throw new Error("Report not found.");
        if (report.status !== "draft") return report;
        if (input.action === "fix" && input.harness === undefined)
            throw new Error("Choose a harness for the repair.");
        const queued = await save(report, {
            ...input,
            status: "queued",
            stage: "Queued",
        });
        tail = tail
            .then(() => execute(queued))
            .catch((error: unknown) => {
                deps.notify?.(
                    `Could not save repair outcome: ${redactDiagnostics(errorMessage(error))}`,
                );
            });
        return queued;
    };
    return {
        list: deps.store.list,
        read: deps.store.read,
        recover: async () => {
            for (const report of await deps.store.list()) {
                if (["queued", "running"].includes(report.status))
                    await save(report, {
                        status: "interrupted",
                        stage: "Server restarted; evidence preserved",
                        failure:
                            "The job was interrupted. Its issue and workspace are preserved; no model session was restarted automatically.",
                    });
            }
        },
        draft: async (bundle: DiagnosticBundle, description: string) => {
            const now = deps.clock.now().toISOString();
            const report: ProblemReport = {
                id: deps.ids.next(),
                createdAt: now,
                updatedAt: now,
                status: "draft",
                stage: "Review diagnostics",
                description: redactDiagnostics(description),
                bundle,
            };
            await deps.store.save(report);
            return report;
        },
        start,
        settled: () => tail,
        shutdown: async () => {
            stopping = true;
            abort.abort();
            await tail;
        },
    };
};
export type ProblemReports = ReturnType<typeof makeProblemReports>;