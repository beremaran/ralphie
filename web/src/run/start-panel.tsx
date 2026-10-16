import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RunView } from "../../../src/server/ports.ts";
import {
    type QueuePreviewIssue,
    queuePreviewQuery,
    runKeys,
    startRun,
} from "../api/runs.ts";

const blockedBy = (issue: QueuePreviewIssue): string =>
    issue.blockers.length === 0
        ? (issue.reason ?? "blocked")
        : `blocked by ${issue.blockers.map(({ number }) => `#${number}`).join(", ")}`;

const QueueRow = ({ issue }: { issue: QueuePreviewIssue }) => (
    <li className="flex flex-wrap items-center gap-2">
        <a className="hover:underline" href={issue.url}>
            {`#${issue.number} ${issue.title}`}
        </a>
        <span
            className={`rounded px-1.5 text-xs ${issue.status === "eligible" ? "bg-green-100 text-green-900" : "bg-neutral-100 text-neutral-700"}`}
        >
            {issue.status === "eligible" ? "eligible" : blockedBy(issue)}
        </span>
    </li>
);

const QueuePreview = ({ repository }: { repository: string }) => {
    const queue = useQuery(queuePreviewQuery(repository));
    if (queue.isError)
        return (
            <p role="alert" className="text-red-700">
                {`Could not preview the queue: ${queue.error.message}`}
            </p>
        );
    if (queue.data === undefined)
        return <p className="text-neutral-500">Reading the queue...</p>;
    if (queue.data.length === 0)
        return (
            <p className="text-neutral-500">
                No open issue matches the intake filters.
            </p>
        );
    return (
        <ol aria-label="Queue preview" className="flex flex-col gap-1">
            {queue.data.map((issue) => (
                <QueueRow key={issue.number} issue={issue} />
            ))}
        </ol>
    );
};

/**
 * The Run tab with no active run: the queue a run would pick up, and Start.
 * The click is the confirmation; runs never start paused.
 */
export const StartPanel = ({
    repository,
    onStarted,
}: {
    readonly repository: string;
    /** Called with the started run; the live stream reports it too. */
    readonly onStarted?: (run: RunView) => void;
}) => {
    const queryClient = useQueryClient();
    const start = useMutation({
        mutationFn: () => startRun(repository),
        onSuccess: async (run) => {
            onStarted?.(run);
            await queryClient.invalidateQueries({
                queryKey: runKeys.list(repository),
            });
        },
    });
    return (
        <section
            aria-label="Start a run"
            className="flex max-w-3xl flex-col gap-4 p-8"
        >
            <div className="flex items-center justify-between gap-4">
                <h2 className="text-lg font-semibold">
                    No run is active for this repository.
                </h2>
                <button
                    type="button"
                    className="rounded bg-primary px-4 py-1.5 text-primary-foreground disabled:opacity-50"
                    disabled={start.isPending}
                    onClick={() => start.mutate()}
                >
                    Start
                </button>
            </div>
            {start.isError && (
                <p role="alert" className="text-red-700">
                    {start.error.message}
                </p>
            )}
            <QueuePreview repository={repository} />
        </section>
    );
};