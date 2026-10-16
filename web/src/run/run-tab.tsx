import { ReportProblem } from "../reports/reports.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import type { ReactNode } from "react";
import type { RunView } from "../../../src/server/ports.ts";
import { controlRun, schedulingLimitsQuery } from "../api/runs.ts";
import { useLiveRun, useOpenRun } from "../live/hooks.ts";
import { defaultIssueNumber, type RunProjection } from "../projection/run.ts";
import {
    effectiveCap,
    type RunControlCommand,
} from "../projection/run-status.ts";
import { RunScreen } from "./run-screen.tsx";
import { StartPanel } from "./start-panel.tsx";

/** Renders the pane beside the issue tree from the streamed run, such as the selected issue's transcript. */
export type RenderRunDetail = (
    run: RunProjection,
    selectedIssue: number | undefined,
) => ReactNode;

/**
 * A live or interrupted run on the Run screen, streamed, with working
 * controls. The server's run change after a command updates the view.
 */
export const LiveRunScreen = ({
    open,
    selectedIssue,
    onSelectIssue,
    renderDetail,
}: {
    readonly open: RunView;
    readonly selectedIssue?: number;
    readonly onSelectIssue?: (issue: number) => void;
    readonly renderDetail?: RenderRunDetail;
}) => {
    const run = useLiveRun(open.runId);
    const limits = useQuery({
        ...schedulingLimitsQuery(open.repository),
        enabled: open.live,
    });
    const command = useMutation({
        mutationFn: (name: RunControlCommand) => controlRun(open.runId, name),
    });
    if (run === undefined)
        return (
            <p className="p-8 text-muted-foreground">
                Connecting to the run...
            </p>
        );
    const issue = selectedIssue ?? defaultIssueNumber(run);
    return (
        <RunScreen
            run={run}
            report={
                <ReportProblem
                    runId={open.runId}
                    {...(selectedIssue === undefined
                        ? {}
                        : { issue: selectedIssue })}
                />
            }
            live={open}
            {...(limits.data === undefined || !open.live
                ? {}
                : { cap: effectiveCap(limits.data) })}
            {...(command.isPending
                ? { pendingCommand: command.variables }
                : {})}
            {...(command.isError
                ? { commandError: command.error.message }
                : {})}
            onCommand={(name) => command.mutate(name)}
            {...(issue === undefined ? {} : { selectedIssue: issue })}
            {...(onSelectIssue === undefined ? {} : { onSelectIssue })}
            detail={renderDetail?.(run, issue)}
        />
    );
};

const issueParam = (value: string | undefined): number | undefined => {
    const number = Number(value);
    return value === undefined || !Number.isInteger(number)
        ? undefined
        : number;
};

/**
 * `/repos/$owner/$repo` and `/issues/$n`: the repository's live or interrupted
 * run, or the start panel when it has none. Selecting an issue opens its URL.
 */
export const RunTab = ({
    renderDetail,
}: {
    readonly renderDetail?: RenderRunDetail;
}) => {
    const { owner = "", repo = "", n } = useParams({ strict: false });
    const navigate = useNavigate();
    const open = useOpenRun(`${owner}/${repo}`);
    if (open === undefined)
        return <StartPanel repository={`${owner}/${repo}`} />;
    const selectedIssue = issueParam(n);
    return (
        <LiveRunScreen
            open={open}
            {...(selectedIssue === undefined ? {} : { selectedIssue })}
            onSelectIssue={(issue) =>
                void navigate({
                    to: "/repos/$owner/$repo/issues/$n",
                    params: { owner, repo, n: String(issue) },
                })
            }
            {...(renderDetail === undefined ? {} : { renderDetail })}
        />
    );
};