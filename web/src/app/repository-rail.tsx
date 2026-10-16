import { Link } from "@tanstack/react-router";
import type { TrackedRepository } from "../api/repositories.ts";
import { repositoryParams } from "../api/repositories.ts";
import { useRepositoryStatus } from "../live/hooks.ts";

const DOT_CLASS = {
    running: "bg-green-500",
    paused: "bg-yellow-500",
    stopping: "bg-orange-500",
    interrupted: "bg-destructive",
} as const;

/** The repository's live run status: a dot named by the run's state and a `stalled` badge. */
const RunStatus = ({ repository }: { repository: string }) => {
    const status = useRepositoryStatus(repository);
    if (status === undefined) return null;
    return (
        <span className="flex shrink-0 items-center gap-1.5">
            {status.stalled && (
                <span className="rounded bg-destructive px-1 text-xs text-white">
                    stalled
                </span>
            )}
            <span
                role="img"
                aria-label={`Run ${status.dot}`}
                title={`Run ${status.dot}`}
                className={`size-2 rounded-full ${DOT_CLASS[status.dot]}`}
            />
        </span>
    );
};

const RepositoryItem = ({ entry }: { entry: TrackedRepository }) => (
    <li>
        <Link
            className="flex items-center justify-between gap-2 rounded px-2 py-1.5 hover:bg-accent"
            to="/repos/$owner/$repo"
            params={repositoryParams(entry.repository)}
            activeProps={{
                "aria-current": "page",
                className: "bg-accent font-medium",
            }}
        >
            <span className="truncate">{entry.repository}</span>
            <RunStatus repository={entry.repository} />
            {entry.diagnostics.length > 0 && (
                <span
                    role="img"
                    aria-label="Invalid configuration"
                    title="This repository's configuration file is invalid."
                    className="text-destructive"
                >
                    !
                </span>
            )}
        </Link>
    </li>
);

export const RepositoryRail = ({
    repositories,
    status,
}: {
    repositories: ReadonlyArray<TrackedRepository> | undefined;
    status: "pending" | "error" | "ready";
}) => (
    <nav
        aria-label="Repositories"
        className="flex w-60 shrink-0 flex-col gap-1 border-r bg-card p-2"
    >
        <div className="px-2 py-2 font-semibold">Ralphie</div>
        <div className="px-2 pb-1 text-[11px] uppercase tracking-wide text-muted-foreground">
            Repositories
        </div>
        {status === "pending" && (
            <p className="px-2 py-1.5">Loading repositories...</p>
        )}
        {status === "error" && (
            <p className="px-2 py-1.5">Could not load repositories.</p>
        )}
        <ul className="flex min-h-0 flex-col gap-0.5 overflow-y-auto">
            {repositories?.map((entry) => (
                <RepositoryItem key={entry.repository} entry={entry} />
            ))}
        </ul>
        <Link className="rounded px-2 py-1.5 hover:bg-accent" to="/repos/new">
            + Add repository
        </Link>
        <Link className="rounded px-2 py-1.5 hover:bg-accent" to="/reports">
            Reports &amp; fixes
        </Link>
        <Link
            className="mt-auto rounded border-t px-2 py-2 text-muted-foreground hover:bg-accent"
            to="/settings"
        >
            Global settings
        </Link>
    </nav>
);