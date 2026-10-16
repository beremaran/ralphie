import { ReportProblem } from "../reports/reports.tsx";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useRunReplay } from "../live/hooks.ts";
import { defaultIssueNumber, type RunProjection } from "../projection/run.ts";
import { RunScreen } from "../run/run-screen.tsx";
import { RunTab as LiveRunTab } from "../run/run-tab.tsx";
import { TranscriptPane } from "../transcript/transcript-pane.tsx";

const Placeholder = ({ children }: { children: string }) => (
    <p className="text-muted-foreground">{children}</p>
);

/** The run beside the transcript of the issue `/issues/$n` selects, when one is. */
const RunWithIssue = ({ run }: { run: RunProjection }) => {
    const {
        owner = "",
        repo = "",
        n,
        runId = "",
    } = useParams({ strict: false });
    const navigate = useNavigate();
    const issue = n === undefined ? defaultIssueNumber(run) : Number(n);
    return (
        <RunScreen
            run={run}
            readOnly
            report={
                <ReportProblem
                    runId={runId}
                    {...(issue === undefined ? {} : { issue })}
                />
            }
            {...(issue === undefined ? {} : { selectedIssue: issue })}
            onSelectIssue={(number) =>
                void navigate({
                    to: "/repos/$owner/$repo/history/$runId/issues/$n",
                    params: { owner, repo, runId, n: String(number) },
                })
            }
            detail={
                issue === undefined ? undefined : (
                    <TranscriptPane run={run} issue={issue} />
                )
            }
        />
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