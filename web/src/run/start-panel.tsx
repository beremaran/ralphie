import {
    useMutation,
    useQuery,
    useQueryClient,
    type UseQueryResult,
} from "@tanstack/react-query";
import { Button } from "../components/ui/button.tsx";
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

/** The prototype's queue row: a muted #n column, the title, a muted label. */
const QueueRow = ({ issue }: { issue: QueuePreviewIssue }) => (
    <li className="flex gap-2 text-sm">
        <span className="w-10 shrink-0 text-muted-foreground">
            {`#${issue.number}`}
        </span>
        <a className="min-w-0 flex-1 hover:underline" href={issue.url}>
            {issue.title}
        </a>
        <span className="shrink-0 text-xs text-muted-foreground">
            {issue.status === "eligible" ? "eligible" : blockedBy(issue)}
        </span>
    </li>
);

const QueuePreview = ({
    queue,
}: {
    queue: UseQueryResult<readonly QueuePreviewIssue[]>;
}) => {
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
        <ol
            aria-label="Queue preview"
            className="max-h-[55dvh] space-y-1 overflow-y-auto"
        >
            {queue.data.map((issue) => (
                <QueueRow key={issue.number} issue={issue} />
            ))}
        </ol>
    );
};

/**
 * The Run tab with no active run: the queue a run would pick up, and Start.
 * The click is the confirmation; runs never start paused, and an empty queue
 * has nothing to confirm.
 */
export const StartPanel = ({ repository }: { readonly repository: string }) => {
    const queryClient = useQueryClient();
    const queue = useQuery(queuePreviewQuery(repository));
    const start = useMutation({
        mutationFn: () => startRun(repository),
        onSuccess: async () => {
            await queryClient.invalidateQueries({
                queryKey: runKeys.list(repository),
            });
        },
    });
    const empty = queue.data !== undefined && queue.data.length === 0;
    return (
        <section
            aria-label="Start a run"
            className="m-6 flex max-w-xl flex-col gap-3 rounded border p-4"
        >
            <p className="text-sm">
                No active run for <b>{repository}</b>. The queue Ralphie would
                drain:
            </p>
            {start.isError && (
                <p role="alert" className="text-destructive">
                    {start.error.message}
                </p>
            )}
            <QueuePreview queue={queue} />
            <Button
                className="self-start"
                disabled={start.isPending || empty}
                onClick={() => start.mutate()}
            >
                {start.isPending ? "Starting…" : "Start"}
            </Button>
        </section>
    );
};