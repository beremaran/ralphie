import { Link, useParams } from "@tanstack/react-router";
import { useLiveRun, useOpenRun, useRunReplay } from "../live/hooks.ts";
import type { RunProjection } from "../projection/run.ts";
import { RunOverview } from "../run/run-overview.tsx";
import { TranscriptPane } from "../transcript/transcript-pane.tsx";

const Placeholder = ({ children }: { children: string }) => (
    <p className="text-muted-foreground">{children}</p>
);

/** The run beside the transcript of the issue `/issues/$n` selects, when one is. */
const RunWithIssue = ({
    run,
    live,
}: {
    run: RunProjection;
    live?: Parameters<typeof RunOverview>[0]["live"];
}) => {
    const { n } = useParams({ strict: false });
    const overview = <RunOverview run={run} live={live} />;
    if (n === undefined) return overview;
    return (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            {overview}
            <TranscriptPane run={run} issue={Number(n)} />
        </div>
    );
};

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

/** The repository's live or interrupted run, streamed; the start panel arrives in a later slice. */
export const RunTab = () => {
    const { owner = "", repo = "" } = useParams({ strict: false });
    const open = useOpenRun(`${owner}/${repo}`);
    const run = useLiveRun(open?.runId);
    if (open === undefined)
        return <Placeholder>No run is active for this repository.</Placeholder>;
    if (run === undefined)
        return <Placeholder>Connecting to the run...</Placeholder>;
    return <RunWithIssue run={run} live={open} />;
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
    return <RunWithIssue run={replay.data} />;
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