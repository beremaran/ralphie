import { ReportProblem } from "../reports/reports.tsx";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { useState } from "react";
import type {
    RunListEntry,
    RunSummary,
    UsageTotal,
} from "../../../src/server/ports.ts";
import { deleteRun, runKeys, runListQuery } from "../api/runs.ts";
import { CONTROL_CLASS } from "../components/ui/control.ts";

type FinishedRun = RunListEntry & { readonly summary: RunSummary };

const isFinished = (run: RunListEntry): run is FinishedRun =>
    run.status === "complete" && run.summary !== undefined;

const NUMBER = new Intl.NumberFormat("en-US");
const COST = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
});

/** `1,200 in · 300 out`, with the cost when the harness reported one. */
const usageText = (usage: UsageTotal): string =>
    [
        `${NUMBER.format(usage.inputTokens)} in`,
        `${NUMBER.format(usage.outputTokens)} out`,
        ...(usage.costUsd === undefined ? [] : [COST.format(usage.costUsd)]),
    ].join(" · ");

const deliveredText = (summary: RunSummary): string => {
    if (summary.delivered === undefined) return "—";
    const awaiting = summary.awaitingMerge ?? 0;
    return awaiting > 0
        ? `${summary.delivered} (+${awaiting} awaiting merge)`
        : String(summary.delivered);
};

const Timestamp = ({ at }: { readonly at: string | undefined }) =>
    at === undefined ? (
        "—"
    ) : (
        <time dateTime={at}>{new Date(at).toLocaleString()}</time>
    );

const HEADERS = [
    "Outcome",
    "Started",
    "Ended",
    "Delivered",
    "Hand-offs",
    "Usage",
] as const;

const RunRow = ({
    run,
    owner,
    repo,
    onDelete,
}: {
    readonly run: FinishedRun;
    readonly owner: string;
    readonly repo: string;
    readonly onDelete: () => void;
}) => {
    const { summary } = run;
    return (
        <tr className="border-b">
            <td className="py-2 pr-4">
                <Link
                    className="underline"
                    to="/repos/$owner/$repo/history/$runId"
                    params={{ owner, repo, runId: run.runId }}
                >
                    <span title={summary.outcome?.reason}>
                        {summary.outcome?.kind ?? "finished"}
                    </span>
                </Link>
            </td>
            <td className="py-2 pr-4">
                <Timestamp at={summary.startedAt} />
            </td>
            <td className="py-2 pr-4">
                <Timestamp at={summary.endedAt} />
            </td>
            <td className="py-2 pr-4">{deliveredText(summary)}</td>
            <td className="py-2 pr-4">
                {summary.handOffs === undefined
                    ? "—"
                    : String(summary.handOffs)}
            </td>
            <td className="py-2 pr-4">{usageText(summary.usage)}</td>
            <td className="py-2">
                <ReportProblem runId={run.runId} />
                <button
                    type="button"
                    className={CONTROL_CLASS}
                    onClick={onDelete}
                >
                    Delete
                </button>
            </td>
        </tr>
    );
};

const DeleteDialog = ({
    runId,
    pending,
    failure,
    onCancel,
    onConfirm,
}: {
    readonly runId: string;
    readonly pending: boolean;
    readonly failure: string | undefined;
    readonly onCancel: () => void;
    readonly onConfirm: () => void;
}) => (
    <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-run-title"
        className="mt-4 rounded border p-4"
    >
        <h2 id="delete-run-title" className="text-lg font-semibold">
            {`Delete run ${runId}?`}
        </h2>
        <p className="mt-2">
            This removes the run's saved state, event log and transcripts from
            run history. GitHub is left alone.
        </p>
        {failure !== undefined && (
            <p role="alert" className="mt-2 text-destructive">
                {failure}
            </p>
        )}
        <div className="mt-3 flex gap-3">
            <button
                type="button"
                className={CONTROL_CLASS}
                disabled={pending}
                onClick={onConfirm}
            >
                Delete run
            </button>
            <button
                type="button"
                className={CONTROL_CLASS}
                disabled={pending}
                onClick={onCancel}
            >
                Cancel
            </button>
        </div>
    </div>
);

const RunTable = ({
    runs,
    owner,
    repo,
    onDelete,
}: {
    readonly runs: ReadonlyArray<FinishedRun>;
    readonly owner: string;
    readonly repo: string;
    readonly onDelete: (runId: string) => void;
}) => (
    <table aria-label="Finished runs" className="w-full text-left">
        <thead>
            <tr className="border-b">
                {HEADERS.map((header) => (
                    <th key={header} className="py-2 pr-4 font-medium">
                        {header}
                    </th>
                ))}
                <th />
            </tr>
        </thead>
        <tbody>
            {runs.map((run) => (
                <RunRow
                    key={run.runId}
                    run={run}
                    owner={owner}
                    repo={repo}
                    onDelete={() => onDelete(run.runId)}
                />
            ))}
        </tbody>
    </table>
);

const useDeleteRun = (repository: string, onDone: () => void) => {
    const queryClient = useQueryClient();
    return useMutation({
        mutationFn: deleteRun,
        onSuccess: async (_result, runId) => {
            queryClient.removeQueries({ queryKey: runKeys.events(runId) });
            await queryClient.invalidateQueries({
                queryKey: runKeys.list(repository),
            });
            onDone();
        },
    });
};

const Message = ({ children }: { readonly children: string }) => (
    <p className="p-8 text-muted-foreground">{children}</p>
);

/** The History tab: the repository's finished runs, each opening read-only, with an in-page delete confirmation. */
export const HistoryTab = () => {
    const { owner = "", repo = "" } = useParams({ strict: false });
    const repository = `${owner}/${repo}`;
    const runs = useQuery(runListQuery(repository));
    const [confirming, setConfirming] = useState<string | undefined>();
    const remove = useDeleteRun(repository, () => setConfirming(undefined));
    if (runs.isError) return <Message>Could not load run history.</Message>;
    if (runs.data === undefined) return <Message>Loading runs...</Message>;
    const finished = runs.data.filter(isFinished);
    if (finished.length === 0) return <Message>No finished runs yet.</Message>;
    const ask = (runId: string | undefined) => {
        remove.reset();
        setConfirming(runId);
    };
    return (
        <section aria-label="History" className="p-8">
            <RunTable
                runs={finished}
                owner={owner}
                repo={repo}
                onDelete={ask}
            />
            {confirming !== undefined && (
                <DeleteDialog
                    runId={confirming}
                    pending={remove.isPending}
                    failure={remove.error?.message}
                    onCancel={() => ask(undefined)}
                    onConfirm={() => remove.mutate(confirming)}
                />
            )}
        </section>
    );
};