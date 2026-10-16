import { Link, useParams } from "@tanstack/react-router";
import { useRunReplay } from "../live/hooks.ts";
import { RunOverview } from "../run/run-overview.tsx";

export { RunTab } from "../run/run-tab.tsx";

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