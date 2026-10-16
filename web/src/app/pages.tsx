import { ReportProblem } from "../reports/reports.tsx";
import { Link, useParams } from "@tanstack/react-router";
import type { RunView } from "../../../src/server/ports.ts";
import { useRunReplay } from "../live/hooks.ts";
import type { RunProjection } from "../projection/run.ts";
import { RunScreen } from "../run/run-screen.tsx";
import { RunTab as LiveRunTab } from "../run/run-tab.tsx";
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
    live?: RunView;
}) => {
    const { n, runId } = useParams({ strict: false });
    const reportId = live?.runId ?? runId ?? run.runId;
    const overview =
        live === undefined ? (
            <RunScreen
                run={run}
                report={
                    reportId === undefined ? undefined : (
                        <ReportProblem
                            runId={reportId}
                            {...(n === undefined ? {} : { issue: Number(n) })}
                        />
                    )
                }
                readOnly
                {...(n === undefined ? {} : { selectedIssue: Number(n) })}
            />
        ) : (
            <RunScreen run={run} live={live} />
        );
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

const transcriptFor = (run: RunProjection, issue: number | undefined) =>
    issue === undefined ? undefined : (
        <TranscriptPane run={run} issue={issue} />
    );

/** The repository's live or interrupted run with the selected issue's transcript, or the start panel. */
export const RunTab = () => <LiveRunTab renderDetail={transcriptFor} />;

export { HistoryTab } from "../history/history-tab.tsx";

/** A finished run, replayed read-only from its recorded events. */
export const PastRunPage = () => {
    const { runId = "" } = useParams({ strict: false });
    const replay = useRunReplay(runId);
    if (replay.isError)
        return (
            <div className="p-8">
                <Placeholder>Could not load this run.</Placeholder>
                <ReportProblem runId={runId} />
            </div>
        );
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