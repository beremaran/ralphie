import { isAbsolute, join } from "node:path";

import type { RunLayout } from "../ports.ts";
import { resolveWorkspacePath } from "../../shared/workspace-path.ts";

const safeRunId = (runId: string): string =>
    runId.replace(/[^a-zA-Z0-9_-]/g, "_") || "run";

/**
 * Where run history lives: `$XDG_STATE_HOME/ralphie/runs`, falling back to
 * `~/.local/state/ralphie/runs`. It sits outside the workspace so removing
 * the workspace never deletes an earlier run's log or diagnostics.
 */
export const runHistoryDirectory = (
    environment: Readonly<Record<string, string | undefined>>,
    homeDirectory: string,
): string => join(ralphieStateDirectory(environment, homeDirectory), "runs");

/** `<state>/ralphie/lock`: the single lock guarding run history. */
export const runHistoryLockPath = (
    environment: Readonly<Record<string, string | undefined>>,
    homeDirectory: string,
): string => join(ralphieStateDirectory(environment, homeDirectory), "lock");

const ralphieStateDirectory = (
    environment: Readonly<Record<string, string | undefined>>,
    homeDirectory: string,
): string => {
    const stateHome = environment.XDG_STATE_HOME;
    const root =
        stateHome !== undefined && stateHome !== "" && isAbsolute(stateHome)
            ? stateHome
            : join(homeDirectory, ".local", "state");
    return join(root, "ralphie");
};

/** Resolve the filesystem layout for one run; the only place that knows it. */
export const makeRunLayout = (
    workspace: string,
    runId: string,
    runsDirectory: string,
): RunLayout => {
    const workspaceRoot = resolveWorkspacePath(workspace);
    const runRoot = join(runsDirectory, safeRunId(runId));
    const issueRoot = join(runRoot, "issues");
    return {
        workspaceRoot,
        runsDirectory,
        runRoot,
        statePath: join(runRoot, "state.json"),
        eventLogPath: join(runRoot, "events.jsonl"),
        issueArtifactsDirectory: (issueNumber) =>
            join(issueRoot, String(issueNumber)),
        issueArtifactsPath: (issueNumber) =>
            join(issueRoot, String(issueNumber), "artifacts.json"),
        diagnosticsDirectory: (issueNumber) =>
            join(issueRoot, String(issueNumber)),
        diagnosticsPath: (issueNumber, name) =>
            join(issueRoot, String(issueNumber), name),
    };
};