import type { RunView } from "../../../src/server/ports.ts";
import { classifyRun, type RunClassification } from "./phase.ts";
import type { IssueState, RunProjection } from "./run.ts";

/**
 * `POST /api/runs/:id/<command>`. Restates `RunControlCommand` from
 * `src/run/ports.ts`, whose imports the browser build cannot type-check.
 */
export type RunControlCommand = "pause" | "resume" | "stop" | "end";

/** Which of Pause, Resume, Stop and End the run accepts now. */
export type EnabledControls = Readonly<Record<RunControlCommand, boolean>>;

const NONE: EnabledControls = {
    pause: false,
    resume: false,
    stop: false,
    end: false,
};

/**
 * The run-control rules (#788) as button states. Stop cannot be withdrawn, so
 * Pause and Resume are disabled while stopping. One Resume clears whatever
 * holds the run: a pause, a stall or an interruption.
 */
export const enabledControls = (
    run: Pick<RunView, "status" | "live" | "phase"> | undefined,
    stalled: boolean,
): EnabledControls => {
    switch (classifyRun(run)) {
        case "interrupted":
            return { ...NONE, resume: true, end: true };
        case "running":
            return { pause: true, resume: stalled, stop: true, end: true };
        case "paused":
            return { pause: false, resume: true, stop: true, end: true };
        case "stopping":
            return { ...NONE, end: true };
        default:
            return NONE;
    }
};

/** The run header's one-word status. */
export const runStatusLabel = (
    run: RunProjection,
    live?: Pick<RunView, "status" | "live" | "phase">,
): string => {
    switch (classifyRun(live)) {
        case "interrupted":
            return "Interrupted";
        case "paused":
            return "Paused";
        case "stopping":
            return "Stopping";
        case "ended":
            return "Ended";
        case "running":
            return Object.keys(run.stalls).length > 0 ? "Stalled" : "Running";
        default:
            if (run.status === "succeeded") return "Finished";
            if (run.status === "failed") return "Failed";
            return "Unfinished";
    }
};

/**
 * The status dot's color, from the information-architecture prototype: red
 * while stalled, zinc for whatever is settled or unknown — gray, never hand-off.
 */
const DOT_CLASS: Partial<Record<RunClassification, string>> = {
    running: "bg-emerald-500",
    paused: "bg-amber-400",
    stopping: "bg-sky-400",
    interrupted: "bg-orange-500",
};

export const runDotClass = (
    classification: RunClassification | undefined,
    stalled = false,
): string => {
    if (stalled) return "bg-red-500";
    if (classification === undefined) return "bg-zinc-700";
    return DOT_CLASS[classification] ?? "bg-zinc-700";
};

const STATE_LABELS: ReadonlyArray<readonly [IssueState, string]> = [
    ["queued", "queued"],
    ["blocked", "blocked"],
    ["running", "running"],
    ["stalled", "stalled"],
    ["completed", "delivered"],
    ["awaiting-merge", "awaiting merge"],
    ["hand-off", "handed off"],
    ["failed", "failed"],
    ["deferred", "deferred"],
    ["skipped", "skipped"],
    ["interrupted", "interrupted"],
];

/** The label a state badge and the header counts use. */
export const issueStateLabel = (state: IssueState): string =>
    STATE_LABELS.find(([candidate]) => candidate === state)?.[1] ?? state;

/** The state's text color, as the transcript header shows it, from the
 * prototype's `issueColor` palette. */
export const STATE_TEXT_CLASS: Partial<Record<IssueState, string>> = {
    running: "text-emerald-300",
    stalled: "text-destructive",
    "hand-off": "text-amber-300",
    failed: "text-destructive",
    interrupted: "text-destructive",
    "awaiting-merge": "text-fuchsia-300",
    completed: "text-zinc-500 line-through",
};

export type IssueCount = {
    readonly state: IssueState;
    readonly label: string;
    readonly count: number;
};

/** Issues per state in a fixed order; states with none are left out. */
export const issueCounts = (run: RunProjection): IssueCount[] => {
    const issues = Object.values(run.issues);
    return STATE_LABELS.map(([state, label]) => ({
        state,
        label,
        count: issues.filter((issue) => issue.state === state).length,
    })).filter(({ count }) => count > 0);
};

/** `GET /api/repositories/:owner/:repo/limits`. */
export type SchedulingLimits = {
    readonly concurrency: number;
    readonly maxIssuesInFlight: number;
};

/** One run's cap: its `concurrency`, held under the global `maxIssuesInFlight`. */
export const effectiveCap = (limits: SchedulingLimits): number =>
    Math.min(limits.concurrency, limits.maxIssuesInFlight);