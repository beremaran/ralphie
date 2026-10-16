import { Button } from "../components/ui/button.tsx";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
    <li className="flex items-start gap-3 border-b px-3 py-2 last:border-0">
        <a className="min-w-0 flex-1 hover:underline" href={issue.url}>
            {`#${issue.number} ${issue.title}`}
        </a>
        <span
            className={`shrink-0 rounded px-1.5 text-xs ${issue.status === "eligible" ? "bg-emerald-500/15 text-emerald-300" : "bg-muted text-muted-foreground"}`}
        >
            {issue.status === "eligible" ? "eligible" : blockedBy(issue)}
        </span>
    </li>
);

const QueuePreview = ({ repository }: { repository: string }) => {
    const queue = useQuery(queuePreviewQuery(repository));
    if (queue.isError)
        return (
            <p role="alert" className="text-destructive">
                {`Could not preview the queue: ${queue.error.message}`}
            </p>
        );
    if (queue.data === undefined)
        return <p className="text-muted-foreground">Reading the queue...</p>;
    if (queue.data.length === 0)
        return (
            <p className="text-muted-foreground">
                No open issue matches the intake filters.
            </p>
        );
    return (
        <div className="overflow-hidden rounded-md border">
            <div className="flex justify-between border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                <span>Queue preview</span>
                <span>{`${queue.data.length} issues · ${queue.data.filter((issue) => issue.status === "eligible").length} eligible`}</span>
            </div>
            <ol
                aria-label="Queue preview"
                className="max-h-[55dvh] overflow-y-auto"
            >
                {queue.data.map((issue) => (
                    <QueueRow key={issue.number} issue={issue} />
                ))}
            </ol>
        </div>
    );
};

/**
 * The Run tab with no active run: the queue a run would pick up, and Start.
 * The click is the confirmation; runs never start paused.
 */
export const StartPanel = ({ repository }: { readonly repository: string }) => {
    const queryClient = useQueryClient();
    const start = useMutation({
        mutationFn: () => startRun(repository),
        onSuccess: async () => {
            await queryClient.invalidateQueries({
                queryKey: runKeys.list(repository),
            });
        },
    });
    return (
        <section
            aria-label="Start a run"
            className="m-6 flex max-w-3xl flex-col gap-4 rounded-lg border bg-card p-5"
        >
            <div>
                <h2 className="font-semibold">
                    No run is active for this repository.
                </h2>
            </div>
            {start.isError && (
                <p role="alert" className="text-destructive">
                    {start.error.message}
                </p>
            )}
            <QueuePreview repository={repository} />
            <div>
                <Button
                    disabled={start.isPending}
                    onClick={() => start.mutate()}
                >
                    {start.isPending ? "Starting…" : "Start"}
                </Button>
            </div>
        </section>
    );
};