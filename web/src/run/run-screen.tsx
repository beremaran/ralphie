import type { ReactNode } from "react";
import type { RunControlCommand } from "../projection/run-status.ts";
import type { RunView } from "../../../src/server/ports.ts";
import { CONTROL_CLASS } from "../components/ui/control.ts";
import { type RunBanner, runBanner } from "../projection/banner.ts";
import { blockerTree } from "../projection/blockers.ts";
import { classifyRun } from "../projection/phase.ts";
import type { RunProjection } from "../projection/run.ts";
import {
    enabledControls,
    issueCounts,
    runDotClass,
    runStatusLabel,
} from "../projection/run-status.ts";
import { IssueTree } from "./issue-tree.tsx";

const BANNER_TEXT: Record<Exclude<RunBanner["kind"], "stalled">, string> = {
    interrupted:
        "This run was interrupted. Resume it, or End it to free the repository.",
    stopping:
        "Stopping: nothing new starts; in-flight issues finish, then the run ends.",
    paused: "Paused: no new issue starts until you resume.",
};

const bannerText = (banner: RunBanner): string =>
    banner.kind === "stalled"
        ? `Stalled (${banner.fault} fault): ${banner.message} Resume retries the probe now.`
        : BANNER_TEXT[banner.kind];

/** The banner for a stalled, paused, stopping or interrupted run. */
export const RunBannerView = ({
    run,
    live,
}: {
    readonly run: RunProjection;
    readonly live?: RunView;
}) => {
    const banner = runBanner(run, live);
    if (banner === undefined) return null;
    return (
        <p
            role="status"
            className={`rounded border px-3 py-2 ${banner.kind === "stalled" || banner.kind === "interrupted" ? "border-destructive/40 bg-destructive/10" : "border-amber-500/40 bg-amber-500/10"}`}
        >
            {bannerText(banner)}
        </p>
    );
};

const COMMANDS: ReadonlyArray<readonly [RunControlCommand, string]> = [
    ["pause", "Pause"],
    ["resume", "Resume"],
    ["stop", "Stop"],
    ["end", "End"],
];

const COMMAND_HINT: Record<RunControlCommand, string> = {
    pause: "Hold the run: no new issue starts and in-flight issues hold at their next step.",
    resume: "Clear whatever holds the run: a pause, a stall or an interruption.",
    stop: "Finish gracefully: nothing new starts, in-flight issues finish. Cannot be withdrawn.",
    end: "End now: sessions are cut and unfinished issues end interrupted.",
};

/** Pause, Resume, Stop and End, enabled per the run-control rules. */
export const RunControls = ({
    run,
    live,
    pendingCommand,
    onCommand,
}: {
    readonly run: RunProjection;
    readonly live?: RunView;
    /** A command in flight; every control waits for it. */
    readonly pendingCommand?: RunControlCommand;
    readonly onCommand?: (command: RunControlCommand) => void;
}) => {
    const enabled = enabledControls(live, Object.keys(run.stalls).length > 0);
    return (
        <div role="group" aria-label="Run controls" className="flex gap-2">
            {COMMANDS.map(([command, label]) => (
                <button
                    key={command}
                    type="button"
                    className={CONTROL_CLASS}
                    title={COMMAND_HINT[command]}
                    disabled={!enabled[command] || pendingCommand !== undefined}
                    onClick={() => onCommand?.(command)}
                >
                    {label}
                </button>
            ))}
        </div>
    );
};

/** Status, issue counts and the effective concurrency cap. */
export const RunSummary = ({
    run,
    live,
    cap,
}: {
    readonly run: RunProjection;
    readonly live?: RunView;
    readonly cap?: number;
}) => {
    const counts = issueCounts(run)
        .map(({ count, label }) => `${count} ${label}`)
        .join(" · ");
    const classification = classifyRun(live);
    const stalled = Object.keys(run.stalls).length > 0;
    const identity = [
        ...(run.runId === undefined ? [] : [`run ${run.runId}`]),
        ...(run.startedAt === undefined
            ? []
            : [`started ${new Date(run.startedAt).toLocaleString()}`]),
        ...(run.endedAt === undefined
            ? []
            : [`ended ${new Date(run.endedAt).toLocaleString()}`]),
    ].join(" · ");
    return (
        <div
            role="group"
            aria-label="Run summary"
            className="flex flex-wrap items-baseline gap-x-4 gap-y-1"
        >
            <span className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs">
                <span
                    className={`size-2 rounded-full ${runDotClass(classification, stalled)} ${classification === "running" && !stalled ? "animate-pulse" : ""}`}
                />
                {runStatusLabel(run, live)}
            </span>
            {identity !== "" && (
                <span className="text-muted-foreground">{identity}</span>
            )}
            {counts !== "" && <span>{counts}</span>}
            {cap !== undefined && (
                <span
                    className="text-muted-foreground"
                    title="The run's concurrency, held under the global maxIssuesInFlight."
                >{`Concurrency cap ${cap}`}</span>
            )}
        </div>
    );
};

export type RunScreenProps = {
    readonly run: RunProjection;
    /** The server's view of a live or interrupted run; absent for a past run. */
    readonly live?: RunView;
    /** Hides the run controls, as history replay does. */
    readonly readOnly?: boolean;
    /** The effective concurrency cap, when known. */
    readonly cap?: number;
    readonly pendingCommand?: RunControlCommand;
    /** Why the last command was refused. */
    readonly commandError?: string;
    readonly onCommand?: (command: RunControlCommand) => void;
    readonly selectedIssue?: number;
    readonly onSelectIssue?: (issue: number) => void;
    /** The pane beside the issue tree, such as the selected issue's transcript. */
    readonly detail?: ReactNode;
    readonly report?: ReactNode;
};

/**
 * The Run screen: header, banner, the blocker tree and a detail pane. The
 * live Run tab and history replay (`readOnly`) both render it.
 */
export const RunScreen = ({
    run,
    live,
    readOnly = false,
    cap,
    pendingCommand,
    commandError,
    onCommand,
    selectedIssue,
    onSelectIssue,
    detail,
    report,
}: RunScreenProps) => (
    <section
        aria-label="Run"
        className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4"
    >
        <div className="flex flex-wrap items-center justify-between gap-4">
            <RunSummary
                run={run}
                {...(live === undefined ? {} : { live })}
                {...(cap === undefined ? {} : { cap })}
            />
            {!readOnly && (
                <RunControls
                    run={run}
                    {...(live === undefined ? {} : { live })}
                    {...(pendingCommand === undefined
                        ? {}
                        : { pendingCommand })}
                    {...(onCommand === undefined ? {} : { onCommand })}
                />
            )}
        </div>
        {!readOnly && commandError !== undefined && (
            <p role="alert" className="text-destructive">
                {commandError}
            </p>
        )}
        {report}
        <RunBannerView run={run} {...(live === undefined ? {} : { live })} />
        <div className="grid min-h-0 flex-1 gap-4 md:grid-cols-[minmax(16rem,24rem)_minmax(0,1fr)]">
            <div className="min-h-0 overflow-y-auto rounded-md border p-2">
                <IssueTree
                    run={run}
                    nodes={blockerTree(run)}
                    {...(selectedIssue === undefined ? {} : { selectedIssue })}
                    {...(onSelectIssue === undefined ? {} : { onSelectIssue })}
                />
            </div>
            {detail !== undefined && (
                <div className="min-h-0 min-w-0">{detail}</div>
            )}
        </div>
    </section>
);