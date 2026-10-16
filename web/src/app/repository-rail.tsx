import { Link } from "@tanstack/react-router";
import type { TrackedRepository } from "../api/repositories.ts";
import { repositoryParams } from "../api/repositories.ts";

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
        className="flex w-64 shrink-0 flex-col gap-1 border-r p-3"
    >
        {status === "pending" && (
            <p className="px-2 py-1.5">Loading repositories...</p>
        )}
        {status === "error" && (
            <p className="px-2 py-1.5">Could not load repositories.</p>
        )}
        <ul className="flex flex-col gap-0.5">
            {repositories?.map((entry) => (
                <RepositoryItem key={entry.repository} entry={entry} />
            ))}
        </ul>
        <Link className="rounded px-2 py-1.5 hover:bg-accent" to="/repos/new">
            + Add repository
        </Link>
        <Link
            className="mt-auto rounded px-2 py-1.5 hover:bg-accent"
            to="/settings"
        >
            Global settings
        </Link>
    </nav>
);