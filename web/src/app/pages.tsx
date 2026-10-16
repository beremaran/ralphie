import { Link, useParams } from "@tanstack/react-router";
import { useLiveRun, useOpenRun, useRunReplay } from "../live/hooks.ts";
import { RunOverview } from "../run/run-overview.tsx";

const Placeholder = ({ children }: { children: string }) => (
    <p className="text-muted-foreground">{children}</p>
);

export const HomePage = () => (
    <section className="p-8">
        <h1 className="text-2xl font-semibold">No repositories tracked yet.</h1>
        <p className="mt-2">
            <Link className="underline" to="/repos/new">
                Add a repository
            </Link>{" "}
            to start a run.
        </p>
    </section>
);

export const AddRepositoryPage = () => (
    <section className="p-8">
        <h1 className="text-2xl font-semibold">Add a repository</h1>
        <Placeholder>Adding repositories arrives in a later slice.</Placeholder>
    </section>
);

/** The repository's live or interrupted run, streamed; the start panel arrives in a later slice. */
export const RunTab = () => {
    const { owner = "", repo = "" } = useParams({ strict: false });
    const open = useOpenRun(`${owner}/${repo}`);
    const run = useLiveRun(open?.runId);
    if (open === undefined)
        return <Placeholder>No run is active for this repository.</Placeholder>;
    if (run === undefined)
        return <Placeholder>Connecting to the run...</Placeholder>;
    return <RunOverview run={run} live={open} />;
};

export const HistoryTab = () => (
    <Placeholder>History arrives in a later slice.</Placeholder>
);

/** A finished run, replayed read-only from its recorded events. */
export const PastRunPage = () => {
    const { runId = "" } = useParams({ strict: false });
    const replay = useRunReplay(runId);
    if (replay.isError)
        return <Placeholder>Could not load this run.</Placeholder>;
    if (replay.data === undefined)
        return <Placeholder>Loading the run...</Placeholder>;
    return <RunOverview run={replay.data} />;
};

export const NotFoundPage = () => (
    <section className="p-8">
        <h1 className="text-2xl font-semibold">Page not found</h1>
        <p className="mt-2">
            <Link className="underline" to="/">
                Go to Ralphie
            </Link>
        </p>
    </section>
);