import { nodeReviewEvidenceFiles } from "./issues/adapters/review-evidence-file-system.ts";
import { makeGitWorkingTreeService } from "./git/adapters/working-tree.ts";
import { makeProblemReports } from "./reports/app/reports.ts";
import { makeRepairSession } from "./reports/app/repair-session.ts";
import { makeReportStore } from "./reports/adapters/store.ts";
import { makeProblemReportTracker } from "./github/adapters/problem-reports.ts";
import { makeReportWorkspace } from "./git/adapters/report-workspace.ts";
import { makeReportsApi } from "./server/app/reports-api.ts";
import { repositorySettingsSchema } from "./config/settings.ts";
import { makeRepositoryServerApi } from "./runtime.ts";
import { intakeFilters } from "./config/app/intake.ts";
import { startHttpServer } from "./server/adapters/http.ts";
import { makeLaunchToken } from "./server/adapters/token.ts";
import { openBrowser } from "./server/adapters/browser.ts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { z } from "zod";

import {
    type ConfigSources,
    type ResolvedRalphieConfig,
    type RalphieCliOptions,
    resolveRalphieConfig,
} from "./options.ts";
import { fileConfigDocumentWriter } from "./config/adapters/file-writer.ts";
import { type InitDependencies, initializeConfig } from "./config/init.ts";
import { defaultConfigDirectory } from "./config/load.ts";
import type { ConfigDocumentWriter } from "./config/ports.ts";
import { handOffLabelsFrom } from "./issues/domain/hand-off.ts";
import { yamlConfigDocumentReader } from "./config/adapters/yaml-file.ts";
import { makeGitHubViewerService } from "./github/adapters/viewer.ts";
import { CommandRunnerLive } from "./process/adapters/command-runner.ts";
import {
    makeProgressCoordinator,
    type ProgressCoordinator,
    type ProgressCoordinatorOptions,
} from "./progress/adapters/coordinator.ts";
import {
    runStartedLine,
    runSummaryLine,
} from "./progress/adapters/lifecycle.ts";
import {
    makeHarnessAdapters,
    makeLiveRuntime,
    type IssueWorkflowRuntime,
    type SkillInjectionSettings,
} from "./runtime.ts";
import {
    HARNESS_NAMES,
    type HarnessModelCatalog,
    type SessionEventListener,
} from "./harness/ports.ts";
import { makeHarnessProbe } from "./harness/adapters/probe.ts";
import { makeHarnessModelCatalog } from "./harness/adapters/models.ts";
import {
    listHarnessModels,
    renderHarnessModels,
} from "./harness/app/models.ts";
import {
    makeHarnessStartupChecker,
    type HarnessStartupChecker,
    type StartupReport,
} from "./harness/app/startup-checks.ts";
import type { RoleAssignment, RoleAssignments } from "./harness/app/roles.ts";
import type { ProgressReporterService } from "./progress/ports.ts";
import { exitCodeForError, RalphieExitCode } from "./workflow/exit-code.ts";
import { issueWorkflow } from "./workflow/workflow.ts";
import type {
    IssueSettings,
    IssueSettingsReading,
    IssueWorkflow,
    SchedulingLimits,
    WorkflowOptions,
} from "./workflow/ports.ts";
import { BUILD_INFO } from "./build-info.ts";
import { makeRunEventLog } from "./run/adapters/event-log.ts";
import type { RunEventLog, RunLayout, RunLockStore } from "./run/ports.ts";
import {
    makeRunLayout,
    repositoryRunsDirectory,
    runHistoryDirectory,
    runHistoryLockPath,
} from "./run/adapters/layout.ts";
import { acquireRunLock } from "./run/app/lock.ts";
import { makeFileRunLockStore } from "./run/adapters/lock.ts";
import { settleUnfinishedRuns, type UnfinishedRun } from "./run/app/startup.ts";
import type { RunState } from "./run/state.ts";
import { systemClock } from "./run/adapters/env.ts";
import { makeFileRunHistory } from "./run/adapters/run-history.ts";
import { pruneFinishedRuns } from "./run/app/history.ts";
import { RalphieError, errorMessage } from "./shared/error.ts";
import {
    makeRunManager,
    type RunExecutionInput,
    type RunStarter,
} from "./server/app/runs.ts";
import { makeRunsApi } from "./server/app/runs-api.ts";
import { makeServerChangeHub } from "./server/app/changes.ts";
import { makeRunEventSource } from "./server/adapters/run-events.ts";
import { makeYamlDocumentStore } from "./config/adapters/yaml-document-store.ts";
import { discoverRepositories } from "./config/repositories.ts";
import { makeIdGenerator } from "./run/adapters/env.ts";
import type { RunControlService } from "./run/ports.ts";
import type { ProgressEvent } from "./progress/ports.ts";
import type { WorkflowSummary } from "./workflow/ports.ts";

const cliOptions = {
    config: { type: "string" },
    open: { type: "boolean" },
    port: { type: "string" },
    host: { type: "string" },
    set: { type: "string", multiple: true },
    output: { type: "string" },
    resume: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean", short: "v" },
} as const;

/** Former flags and the config key that replaces each one. */
const REMOVED_FLAGS: Readonly<Record<string, string>> = {
    branch: `branch in repos/<owner>/<repo>.yaml`,
    b: `branch in repos/<owner>/<repo>.yaml`,
    "verify-command": `verify in repos/<owner>/<repo>.yaml`,
    "issue-label": "intake.requireLabels",
    "issue-sort": "intake.sort",
    "implementation-attempts": "limits.implementationAttempts",
    "max-decomposition-depth": "limits.maxDecompositionDepth",
    workspace: "workspace",
    model: "harnesses.<harness>.model or roles.<role>.model",
    thinking: "harnesses.<harness>.effort or roles.<role>.effort",
};

/** Former flags whose replacement is not a single config key. */
const REMOVED_FLAG_MESSAGES: Readonly<Record<string, string>> = {
    "notify-needs-attention":
        "Hand-offs are always on: Ralphie always comments and relabels an issue it hands to a human.",
    "needs-attention-label":
        "Hand-offs are always on. Set labels.ready-for-human in the config file to rename the hand-off label, or override it for one run with --set.",
};

type ParsedCli = {
    readonly run: boolean;
    readonly server: {
        readonly open: boolean;
        readonly port: number;
        readonly host: string;
    };
    readonly init: boolean;
    readonly models: boolean;
    readonly drain: boolean;
    readonly help: boolean;
    readonly version: boolean;
    readonly options: RalphieCliOptions;
};

const asString = (
    values: Record<string, unknown>,
    name: string,
): string | undefined => {
    const value = values[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new Error(`Option --${name} requires a string value.`);
    }
    return value;
};

const asNonEmptyString = (
    values: Record<string, unknown>,
    name: string,
): string | undefined => {
    const value = asString(values, name);
    return value === undefined
        ? undefined
        : z.string().trim().min(1).parse(value);
};

const asBoolean = (values: Record<string, unknown>, name: string): boolean =>
    values[name] === true;

const asStrings = (
    values: Record<string, unknown>,
    name: string,
): ReadonlyArray<string> => {
    const value = values[name];
    if (value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map((item) =>
        z.string().parse(item),
    );
};

const outputModeSchema = z.enum(["default", "json"]);

/** Fail on any former flag, naming the config key that replaces it. */
const rejectRemovedFlags = (args: ReadonlyArray<string>): void => {
    const { tokens } = parseArgs({
        args: [...args],
        options: cliOptions,
        allowPositionals: true,
        strict: false,
        tokens: true,
    });
    for (const token of tokens) {
        if (token.kind !== "option") continue;
        const tailored = REMOVED_FLAG_MESSAGES[token.name];
        if (tailored !== undefined) {
            throw new RalphieError({
                message: `Option ${token.rawName} was removed. ${tailored}`,
            });
        }
        const key = REMOVED_FLAGS[token.name];
        if (key !== undefined) {
            throw new RalphieError({
                message: `Option ${token.rawName} was removed. Set ${key} in the config file instead, or override it for one run with --set.`,
            });
        }
    }
};

const parseCliOptions = (
    values: Record<string, unknown>,
    repo: string | undefined,
): RalphieCliOptions => {
    const rawOutput = asNonEmptyString(values, "output");
    const outputValue =
        rawOutput === undefined ? undefined : outputModeSchema.parse(rawOutput);
    const configDirectory = asNonEmptyString(values, "config");

    return {
        ...(repo === undefined ? {} : { repo }),
        ...(configDirectory === undefined ? {} : { configDirectory }),
        overrides: asStrings(values, "set"),
        json: outputValue === "json",
        resume: asBoolean(values, "resume"),
    };
};

const COMMANDS = ["init", "models", "drain", "run"] as const;

const unknownCommand = (argument: string): RalphieError =>
    new RalphieError({
        message: `Unknown command "${argument}". To drain a repository, run: ralphie drain ${argument}\nRun ralphie --help for the commands.`,
    });

/** Reject an unknown command, a wrong argument count, or flags a command refuses. */
const assertCommandShape = (
    command: string | undefined,
    rest: ReadonlyArray<string>,
    values: Record<string, unknown>,
): void => {
    if (command === undefined) return;
    if (!COMMANDS.some((name) => name === command)) {
        throw unknownCommand(command);
    }
    assertServerFlags(command, values);
    const drain = command === "drain";
    if (drain && rest.length === 0) {
        throw new RalphieError({
            message: "Missing repository: run ralphie drain owner/repo.",
        });
    }
    if (rest.length > (drain ? 1 : 0)) {
        throw new Error(`Unexpected argument: ${rest[drain ? 1 : 0]}`);
    }
    if (
        command === "models" &&
        (values.config !== undefined || values.set !== undefined)
    ) {
        throw new Error(
            "ralphie models does not accept --config or --set; it queries every supported harness on PATH.",
        );
    }
};

const assertServerFlags = (
    command: string,
    values: Record<string, unknown>,
): void => {
    if (command !== "drain" && values.resume !== undefined)
        throw new Error("--resume is only available on ralphie drain.");
    if (command === "run") {
        if (values.output !== undefined || values.set !== undefined)
            throw new Error("ralphie run does not accept --output or --set.");
        return;
    }
    if (
        values.open !== undefined ||
        values.port !== undefined ||
        values.host !== undefined
    )
        throw new Error(
            "--open, --port and --host are only available on ralphie run.",
        );
};

/** Parse the public `ralphie <command> [options]` command line. */
export const parseCliArgs = (args: ReadonlyArray<string>): ParsedCli => {
    rejectRemovedFlags(args);
    const parsed = parseArgs({
        args: [...args],
        options: cliOptions,
        allowPositionals: true,
        strict: true,
    });
    const [command, ...rest] = parsed.positionals;
    const values = parsed.values as Record<string, unknown>;
    const version = asBoolean(values, "version");
    assertCommandShape(command, rest, values);
    const drain = command === "drain";
    return {
        run: command === "run",
        server: {
            open: asBoolean(values, "open"),
            port: z.coerce
                .number()
                .int()
                .min(0)
                .max(65535)
                .parse(asString(values, "port") ?? 7337),
            host: asNonEmptyString(values, "host") ?? "127.0.0.1",
        },
        init: command === "init",
        models: command === "models",
        drain,
        help: asBoolean(values, "help") || (command === undefined && !version),
        version,
        options: parseCliOptions(values, drain ? rest[0] : undefined),
    };
};

export const HELP_TEXT = `Usage: ralphie drain [owner/]repository [options]
       ralphie run [--open] [--port <n>] [--host <addr>] [--config <dir>]
       ralphie init [--config <dir>]
       ralphie models [--output json]

Turn open GitHub issues into reviewed commits through coding-agent harnesses.

\`ralphie drain\` works through a repository's ready issues headlessly, then
exits. The repository is owner/name or a GitHub HTTPS or SSH clone URL. A bare
name takes its owner from the gh login. The repository must be tracked: it
needs a repos/<owner>/<repo>.yaml file in the config directory. Every other
setting comes from config.yaml and that file. Only one drain (or server) runs
at a time. \`ralphie init\` finds the harnesses on
PATH and writes a starter config.yaml and an empty repos/ directory, never
overwriting an existing config.yaml. \`ralphie models\` lists models from every
supported harness on PATH, without a repository or config. Unavailable harnesses are
reported separately.

Options:
      --open                   Open the server launch URL in a browser (run only)
      --port <n>               Server port (default 7337; 0 chooses an available port)
      --host <addr>            Server bind address (default 127.0.0.1)
      --config <dir>           Directory holding config.yaml and repos/
                               (default $XDG_CONFIG_HOME/ralphie, else ~/.config/ralphie)
      --set <path=value>       Override a repository setting for this run (repeatable); never
                               written to a file, for example
                               --set limits.reviewRounds=3 or --set intake.sort=updated:desc
      --output <mode>          Output: default (lifecycle lines on stderr) or json
                               (the event-log records as JSON Lines on stdout)
  -h, --help                   Show this help
  -v, --version                Show version (use --output json for build metadata)

Environment:
  XDG_CONFIG_HOME              Base directory for the default config directory (default ~/.config)
  GH_TOKEN                     GitHub.com token for gh (preferred)
  GITHUB_TOKEN                 Fallback GitHub.com token alias for gh
                               Interactive \`gh auth login\` or a mounted GitHub CLI profile is not required

Exit codes: 0 the queue drained (hand-offs count), 1 failure, 130 interrupted.
A limit, outage or expired login stalls the run until it clears; it never exits.

Sessions run through the harness CLIs named in the config file (claude by
default), which bring their own login or credentials.
`;

export type CommandRuntime = IssueWorkflowRuntime & {
    readonly dispose?: () => Promise<void>;
};

export type CommandFactories = {
    readonly makeCoordinator?: (
        options: ProgressCoordinatorOptions,
    ) => ProgressCoordinator;
    readonly makeRuntime?: (input: {
        readonly progress: ProgressCoordinator["progress"];
        readonly layout: RunLayout;
        readonly sessionListener: SessionEventListener;
        readonly skills: SkillInjectionSettings;
    }) => CommandRuntime;
    readonly runWorkflow?: IssueWorkflow["run"];
    /** Opens the run-history lock file at a path. */
    readonly makeRunLock?: (path: string) => RunLockStore;
    /** Checks the assigned harnesses before any work starts. */
    readonly checkHarnesses?: HarnessStartupChecker;
    /** Detects installed harnesses for `ralphie init`. */
    readonly harnessProbe?: InitDependencies["probe"];
    /** Queries harness metadata without beginning a model turn. */
    readonly modelCatalog?: HarnessModelCatalog;
    /** Creates the config file for `ralphie init`. */
    readonly configWriter?: ConfigDocumentWriter;
    /** The authenticated gh login, read only to complete a bare repository name. */
    readonly githubLogin?: () => Promise<string>;
};

export type CommandOutput = {
    readonly stdout: (text: string) => void;
    readonly stderr: (text: string) => void;
};

export type RunCommandInput = {
    readonly signal?: AbortSignal;
    /** Explicit test seams; production callers should use the defaults. */
    readonly factories?: CommandFactories;
    readonly output?: CommandOutput;
    /** Environment consulted for the default config location. */
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly homeDirectory?: string;
};

const commandOutput = (output?: CommandOutput): CommandOutput =>
    output ?? {
        stdout: (text) => process.stdout.write(text),
        stderr: (text) => process.stderr.write(text),
    };

const resolveCommandFactories = (
    factories: CommandFactories = {},
): Required<CommandFactories> => ({
    makeCoordinator: factories.makeCoordinator ?? makeProgressCoordinator,
    makeRuntime: factories.makeRuntime ?? makeLiveRuntime,
    runWorkflow: factories.runWorkflow ?? issueWorkflow.run,
    makeRunLock: factories.makeRunLock ?? makeFileRunLockStore,
    checkHarnesses:
        factories.checkHarnesses ??
        makeHarnessStartupChecker(
            makeHarnessProbe({
                runner: CommandRunnerLive,
                adapters: makeHarnessAdapters(CommandRunnerLive),
            }),
        ),
    harnessProbe:
        factories.harnessProbe ??
        makeHarnessProbe({
            runner: CommandRunnerLive,
            adapters: makeHarnessAdapters(CommandRunnerLive),
        }),
    configWriter: factories.configWriter ?? fileConfigDocumentWriter,
    modelCatalog:
        factories.modelCatalog ?? makeHarnessModelCatalog(CommandRunnerLive),
    githubLogin:
        factories.githubLogin ??
        makeGitHubViewerService(CommandRunnerLive).login,
});

const configSourcesFor = (
    input: RunCommandInput,
    githubLogin: () => Promise<string>,
): ConfigSources => ({
    reader: yamlConfigDocumentReader,
    environment: input.environment ?? process.env,
    homeDirectory: input.homeDirectory ?? homedir(),
    currentDirectory: process.cwd(),
    githubLogin,
});

const runsRootFor = (input: RunCommandInput): string =>
    runHistoryDirectory(
        input.environment ?? process.env,
        input.homeDirectory ?? homedir(),
    );

/** Lay out this run in the repository's run history. */
const prepareRunHistory = (
    config: ResolvedRalphieConfig,
    input: RunCommandInput,
    runId: string,
): RunLayout =>
    makeRunLayout(
        config.settings.workspace,
        runId,
        repositoryRunsDirectory(runsRootFor(input), config.repo),
    );

/** Auto-cleanup of the repository's finished runs, per its effective settings. */
const cleanUpRunHistory = async (
    startConfig: ResolvedRalphieConfig,
    reload: () => Promise<ResolvedRalphieConfig>,
    input: RunCommandInput,
): Promise<void> => {
    // Settings are read again now, so edits made during the run apply.
    const config = await reload().catch(() => startConfig);
    if (!config.settings.history.autoCleanup) return;
    await pruneFinishedRuns({
        history: makeFileRunHistory(runsRootFor(input)),
        repository: config.repo,
        keep: config.settings.history.keep,
    });
};

const eventLogFor = (layout: RunLayout): RunEventLog =>
    makeRunEventLog({ path: layout.eventLogPath });

const makeCommandCoordinator = (
    config: ResolvedRalphieConfig,
    runId: string,
    factory: NonNullable<CommandFactories["makeCoordinator"]>,
    output: CommandOutput,
    eventLog: RunEventLog,
): ProgressCoordinator =>
    factory({
        runId,
        eventLog,
        ...(config.json
            ? { json: output.stdout }
            : { lifecycle: output.stderr }),
    });

/**
 * The bundled skills sit beside the entry point's parent directory, both from
 * source (`src/`) and from the bundle (`dist/`).
 */
const BUNDLED_SKILLS_DIRECTORY = resolve(
    import.meta.dir,
    "..",
    "vendor",
    "mattpocock-skills",
);

const skillSettingsFor = (
    config: ResolvedRalphieConfig,
): SkillInjectionSettings => ({
    directory:
        config.settings.skills.dir === undefined
            ? BUNDLED_SKILLS_DIRECTORY
            : resolve(config.settings.skills.dir),
    labels: config.settings.labels,
});

/**
 * The issue-scoped settings of one resolved configuration (ADR-0010): what
 * each issue takes when it starts. Run-scoped keys stay in the workflow options.
 */
const issueSettingsFor = (config: ResolvedRalphieConfig): IssueSettings => {
    const { settings } = config;
    return {
        merge: settings.merge,
        roles: config.roles,
        sessionLimits: {
            editTimeoutMs: settings.limits.sessionTimeoutMinutes.edit * 60_000,
            readOnlyTimeoutMs:
                settings.limits.sessionTimeoutMinutes.readOnly * 60_000,
            ...(settings.limits.maxBudgetUsd === undefined
                ? {}
                : { maxBudgetUsd: settings.limits.maxBudgetUsd }),
        },
        verificationCommands: settings.verify,
        implementationAttempts: settings.limits.implementationAttempts,
        reviewRounds: settings.limits.reviewRounds,
        verificationFixes: settings.limits.verificationFixes,
        skillsDirectory: skillSettingsFor(config).directory,
    };
};

const workflowOptionsFor = (
    config: ResolvedRalphieConfig,
    input: RunCommandInput,
    runId: string,
): WorkflowOptions => {
    const { settings } = config;
    const issue = issueSettingsFor(config);
    return {
        repo: config.repo,
        ...(settings.branch === undefined ? {} : { branch: settings.branch }),
        issueFilters: intakeFilters(settings),
        verificationCommands: settings.verify,
        merge: settings.merge,
        implementationAttempts: settings.limits.implementationAttempts,
        reviewRounds: settings.limits.reviewRounds,
        verificationFixes: settings.limits.verificationFixes,
        roles: config.roles,
        ...(issue.sessionLimits === undefined
            ? {}
            : { sessionLimits: issue.sessionLimits }),
        workspace: settings.workspace,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        runId,
        handOffLabels: handOffLabelsFrom(settings.labels),
        ...(settings.triage.enabled
            ? {
                  triage: {
                      labels: settings.labels,
                      requireLabels: settings.intake.requireLabels,
                  },
              }
            : {}),
    };
};

/**
 * Re-reads `concurrency` and `maxIssuesInFlight` from the same config sources
 * the run started with, so command-line overrides still win and an edit to a
 * config file takes effect at the next scheduling decision. While the settings
 * are invalid the last valid limits apply; the issue-start read stalls the run.
 */
const liveSchedulingLimits = (
    config: ResolvedRalphieConfig,
    options: RalphieCliOptions,
    input: RunCommandInput,
    factories: Required<CommandFactories>,
): (() => Promise<SchedulingLimits>) => {
    let last: SchedulingLimits = {
        concurrency: config.settings.concurrency,
        maxIssuesInFlight: config.settings.maxIssuesInFlight,
    };
    return async () => {
        try {
            const current = await resolveRalphieConfig(
                { ...options, repo: config.repo },
                configSourcesFor(input, factories.githubLogin),
            );
            last = {
                concurrency: current.settings.concurrency,
                maxIssuesInFlight: current.settings.maxIssuesInFlight,
            };
        } catch {
            // Keeps the last valid limits; the next issue start reports the error.
        }
        return last;
    };
};

/**
 * Startup checks for one run. Each role's assignment is checked once: a check
 * covers the roles not seen before, and a cached result is reused, so a
 * re-read checks only what it newly assigns. Warnings come back for new checks only.
 */
const makeStartupChecks = (
    check: HarnessStartupChecker,
): ((config: ResolvedRalphieConfig) => Promise<StartupReport>) => {
    const reports = new Map<string, StartupReport>();
    return async (config) => {
        const triageEnabled = config.settings.triage.enabled;
        const maxBudgetUsd = config.settings.limits.maxBudgetUsd;
        const experimental: ReadonlyArray<string> = HARNESS_NAMES.filter(
            (name) => config.settings.harnesses[name]?.experimental === true,
        );
        const roles = Object.entries(config.roles).filter(
            ([role]) => role !== "triager" || triageEnabled,
        ) as Array<[string, RoleAssignment]>;
        const keyOf = ([role, assignment]: [string, RoleAssignment]) =>
            JSON.stringify([
                role,
                assignment.harness,
                assignment.approval,
                experimental.includes(assignment.harness),
                maxBudgetUsd !== undefined,
            ]);
        const unchecked = roles.filter((entry) => !reports.has(keyOf(entry)));
        const warnings: string[] = [];
        if (unchecked.length > 0) {
            const report = await check({
                roles: Object.fromEntries(
                    unchecked,
                ) as Partial<RoleAssignments>,
                maxBudgetUsd,
                triageEnabled,
                experimentalHarnesses: experimental,
            });
            for (const entry of unchecked) reports.set(keyOf(entry), report);
            warnings.push(...report.warnings);
        }
        const errors = roles.flatMap(
            (entry) => reports.get(keyOf(entry))?.errors ?? [],
        );
        return {
            errors: [...new Set(errors)],
            warnings: [...new Set(warnings)],
        };
    };
};

/**
 * Re-reads the issue-scoped settings for each issue start (ADR-0010). Settings
 * that do not resolve, or that name a harness the startup checks reject, give
 * an invalid reading, which the workflow turns into a `config` stall.
 */
const issueSettingsReader =
    (
        config: ResolvedRalphieConfig,
        options: RalphieCliOptions,
        input: RunCommandInput,
        factories: Required<CommandFactories>,
        checks: (config: ResolvedRalphieConfig) => Promise<StartupReport>,
        progress: ProgressReporterService,
    ): (() => Promise<IssueSettingsReading>) =>
    async () => {
        let current: ResolvedRalphieConfig;
        let report: StartupReport;
        try {
            current = await resolveRalphieConfig(
                { ...options, repo: config.repo },
                configSourcesFor(input, factories.githubLogin),
            );
            report = await checks(current);
        } catch (error) {
            return { valid: false, message: errorMessage(error) };
        }
        for (const warning of report.warnings) {
            await progress.emit({
                stage: "agent-runtime",
                status: "info",
                message: `Warning: ${warning}`,
            });
        }
        if (report.errors.length > 0) {
            return {
                valid: false,
                message: `Harness startup checks failed:\n${report.errors
                    .map((error) => `  - ${error}`)
                    .join("\n")}`,
            };
        }
        return { valid: true, settings: issueSettingsFor(current) };
    };

/** Fail fast, naming the fix, when the configured harnesses cannot run. */
const runStartupChecks = async (
    checks: (config: ResolvedRalphieConfig) => Promise<StartupReport>,
    config: ResolvedRalphieConfig,
    progress: ProgressReporterService,
): Promise<void> => {
    const report = await checks(config);
    for (const warning of report.warnings) {
        await progress.emit({
            stage: "agent-runtime",
            status: "info",
            message: `Warning: ${warning}`,
        });
    }
    if (report.errors.length > 0) {
        throw new RalphieError({
            message: `Harness startup checks failed:\n${report.errors
                .map((error) => `  - ${error}`)
                .join("\n")}`,
        });
    }
};

const commandErrorFor = (error: unknown, signal: AbortSignal): Error => {
    const message = errorMessage(error);
    process.exitCode = exitCodeForError(error, signal);
    return new Error(message, { cause: error });
};

const disposeCommandResources = async (
    runtime: CommandRuntime | undefined,
    coordinator: ProgressCoordinator | undefined,
    commandError: Error | undefined,
): Promise<void> => {
    let cleanupError: unknown;
    try {
        await runtime?.dispose?.();
    } catch (error) {
        cleanupError = error;
    }
    try {
        await coordinator?.dispose();
    } catch (error) {
        cleanupError ??= error;
    }
    if (commandError === undefined && cleanupError !== undefined) {
        throw cleanupError;
    }
};

const runModelsCommand = async (
    factories: Required<CommandFactories>,
    output: CommandOutput,
    json: boolean,
    signal?: AbortSignal,
): Promise<void> => {
    const listings = await listHarnessModels(
        factories.harnessProbe,
        factories.modelCatalog,
        signal,
    );
    output.stdout(
        json
            ? `${JSON.stringify({ harnesses: listings })}\n`
            : renderHarnessModels(listings),
    );
    if (!listings.some((listing) => listing.status === "available")) {
        throw new RalphieError({
            message:
                "No harness could list models. Install or authenticate a supported harness and retry.",
        });
    }
};

const runInitCommand = async (
    factories: Required<CommandFactories>,
    output: CommandOutput,
    options: RalphieCliOptions,
    input: RunCommandInput,
): Promise<void> => {
    const result = await initializeConfig(
        { probe: factories.harnessProbe, writer: factories.configWriter },
        options.configDirectory ??
            defaultConfigDirectory(
                input.environment ?? process.env,
                input.homeDirectory ?? homedir(),
            ),
    );
    output.stdout(
        [
            `Wrote ${result.path}`,
            `Created ${result.repositoriesDirectory}`,
            `Harnesses found: ${result.detected.join(", ")}`,
            `Edit ${result.path}, then track a repository by creating ${join(result.repositoriesDirectory, "<owner>", "<repo>.yaml")} (an empty file is enough).`,
            "Run it with: ralphie drain owner/repository",
            "",
        ].join("\n"),
    );
};

/**
 * Settles the repository's unfinished runs while this process holds the lock,
 * ending any that cannot resume, with a notice for each.
 */
const settleStartupRuns = (
    config: ResolvedRalphieConfig,
    input: RunCommandInput,
    output: CommandOutput,
): Promise<UnfinishedRun> =>
    settleUnfinishedRuns({
        history: makeFileRunHistory(runsRootFor(input)),
        repository: config.repo,
        at: systemClock.now().toISOString(),
        notify: (message) => output.stderr(`${message}\n`),
    });

/**
 * The interrupted run this drain continues, when `--resume` was asked for.
 * Without the flag an interrupted run blocks the drain; with it and no run
 * to resume, the drain fails.
 */
const resumableRunFor = (
    config: ResolvedRalphieConfig,
    options: RalphieCliOptions,
    unfinished: UnfinishedRun,
): RunState | undefined => {
    if (unfinished.kind === "none") {
        if (options.resume === true) {
            throw new RalphieError({
                message: `No interrupted run to resume for ${config.repo}.`,
            });
        }
        return undefined;
    }
    if (options.resume === true) return unfinished.state;
    throw new RalphieError({
        message: `Run ${unfinished.state.runId} for ${config.repo} was interrupted. Resume it with: ralphie drain ${config.repo} --resume`,
    });
};

/** The run this drain starts or continues: a new id, or the interrupted run's own. */
const startingRunFor = async (
    config: ResolvedRalphieConfig,
    input: RunCommandInput,
    options: RalphieCliOptions,
    output: CommandOutput,
): Promise<{
    readonly runId: string;
    readonly resume: RunState | undefined;
}> => {
    const unfinished = await settleStartupRuns(config, input, output);
    const resume = resumableRunFor(config, options, unfinished);
    return { runId: resume?.runId ?? crypto.randomUUID(), resume };
};

/** Drain the repository's queue once, holding the run-history lock. */
const runDrainCommand = async (
    factories: Required<CommandFactories>,
    output: CommandOutput,
    options: RalphieCliOptions,
    input: RunCommandInput,
): Promise<void> => {
    const config = await resolveRalphieConfig(
        options,
        configSourcesFor(input, factories.githubLogin),
    );
    const lock = await acquireRunLock(
        factories.makeRunLock(
            runHistoryLockPath(
                input.environment ?? process.env,
                input.homeDirectory ?? homedir(),
            ),
        ),
        {
            pid: process.pid,
            kind: "drain",
            startedAt: systemClock.now().toISOString(),
        },
        (notice) => output.stderr(`${notice}\n`),
    );
    let runEventLog: RunEventLog | undefined;
    let coordinator: ProgressCoordinator | undefined;
    let runtime: CommandRuntime | undefined;
    let commandError: Error | undefined;

    try {
        const { runId, resume } = await startingRunFor(
            config,
            input,
            options,
            output,
        );
        const layout = prepareRunHistory(config, input, runId);
        runEventLog = eventLogFor(layout);
        if (!config.json) {
            output.stderr(
                resume === undefined
                    ? runStartedLine(runId, layout.runRoot)
                    : `Resuming interrupted run ${runId}.\n`,
            );
        }
        coordinator = makeCommandCoordinator(
            config,
            runId,
            factories.makeCoordinator,
            output,
            runEventLog,
        );
        const checks = makeStartupChecks(factories.checkHarnesses);
        await runStartupChecks(checks, config, coordinator.progress);
        runtime = factories.makeRuntime({
            progress: coordinator.progress,
            layout,
            sessionListener: coordinator.sessionListener,
            skills: skillSettingsFor(config),
        });
        const summary = await runWorkflowFor(
            factories,
            config,
            options,
            input,
            {
                runtime,
                runId,
                resume,
                progress: coordinator.progress,
                checks,
            },
        );
        process.exitCode = RalphieExitCode.Success;
        if (!config.json)
            output.stderr(
                runSummaryLine(runId, summary.counts, summary.outcomes),
            );
    } catch (error) {
        commandError = commandErrorFor(
            error,
            input.signal ?? new AbortController().signal,
        );
        throw commandError;
    } finally {
        try {
            await disposeCommandResources(runtime, coordinator, commandError);
        } finally {
            runEventLog?.close();
            try {
                await cleanUpRunHistory(
                    config,
                    () =>
                        resolveRalphieConfig(
                            { ...options, repo: config.repo },
                            configSourcesFor(input, factories.githubLogin),
                        ),
                    input,
                );
            } finally {
                await lock.release();
            }
        }
    }
};

const waitForShutdown = (signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
    });

/**
 * One run's workflow, with the live readers every run takes: the scheduling
 * limits, the issue-scoped settings and, for the server, its run control.
 */
const runWorkflowFor = (
    factories: Required<CommandFactories>,
    config: ResolvedRalphieConfig,
    options: RalphieCliOptions,
    input: RunCommandInput,
    run: {
        readonly runtime: CommandRuntime;
        readonly runId: string;
        readonly resume: RunState | undefined;
        readonly progress: ProgressReporterService;
        readonly checks: (
            config: ResolvedRalphieConfig,
        ) => Promise<StartupReport>;
        readonly control?: RunControlService;
        readonly signal?: AbortSignal;
    },
): Promise<WorkflowSummary> => {
    const scoped: RunCommandInput =
        run.signal === undefined ? input : { ...input, signal: run.signal };
    return factories.runWorkflow(
        {
            ...workflowOptionsFor(config, scoped, run.runId),
            resume: run.resume,
        },
        {
            ...run.runtime,
            ...(run.control === undefined ? {} : { runControl: run.control }),
            schedulingLimits: liveSchedulingLimits(
                config,
                options,
                input,
                factories,
            ),
            issueSettings: issueSettingsReader(
                config,
                options,
                input,
                factories,
                run.checks,
                run.progress,
            ),
        },
    );
};

/** Copies each progress event to the run log and reports stalls as they start and clear. */
const withStallObserver = (
    log: RunEventLog,
    onStall: (message: string) => void,
): RunEventLog => ({
    ...log,
    append: (event: ProgressEvent) => {
        log.append(event);
        if (event.stage === "stall") onStall(event.message);
    },
});

/**
 * Executes one server run, from its layout to the end of the workflow, with no
 * terminal output: the run log and the server's streams carry its progress.
 */
const executeServerRun = async (
    factories: Required<CommandFactories>,
    config: ResolvedRalphieConfig,
    options: RalphieCliOptions,
    input: RunCommandInput,
    checks: (config: ResolvedRalphieConfig) => Promise<StartupReport>,
    run: RunExecutionInput,
): Promise<void> => {
    const layout = prepareRunHistory(config, input, run.runId);
    const eventLog = withStallObserver(eventLogFor(layout), run.onStall);
    const silent: CommandOutput = { stdout: () => {}, stderr: () => {} };
    const coordinator = makeCommandCoordinator(
        config,
        run.runId,
        factories.makeCoordinator,
        silent,
        eventLog,
    );
    let runtime: CommandRuntime | undefined;
    try {
        runtime = factories.makeRuntime({
            progress: coordinator.progress,
            layout,
            sessionListener: coordinator.sessionListener,
            skills: skillSettingsFor(config),
        });
        await runWorkflowFor(factories, config, options, input, {
            runtime,
            runId: run.runId,
            resume: run.resume,
            progress: coordinator.progress,
            checks,
            control: run.control,
            signal: run.signal,
        });
    } finally {
        try {
            await disposeCommandResources(runtime, coordinator, undefined);
        } finally {
            eventLog.close();
            await cleanUpRunHistory(
                config,
                () =>
                    resolveRalphieConfig(
                        { ...options, repo: config.repo },
                        configSourcesFor(input, factories.githubLogin),
                    ),
                input,
            );
        }
    }
};

/**
 * The server's run starter: checks the repository's configuration and harnesses
 * before a run is registered, then runs it through the same path as `drain`.
 */
const serverRunStarter = (
    factories: Required<CommandFactories>,
    options: RalphieCliOptions,
    input: RunCommandInput,
): RunStarter => ({
    prepare: async (repository) => {
        const config = await resolveRalphieConfig(
            { ...options, repo: repository },
            configSourcesFor(input, factories.githubLogin),
        );
        const checks = makeStartupChecks(factories.checkHarnesses);
        const report = await checks(config);
        if (report.errors.length > 0)
            throw new RalphieError({
                message: `Harness startup checks failed:\n${report.errors
                    .map((error) => `  - ${error}`)
                    .join("\n")}`,
            });
        return (run) =>
            executeServerRun(factories, config, options, input, checks, run);
    },
});

/** The slugs of the repositories tracked in the configuration directory. */
const trackedRepositories = async (
    configDirectory: string,
): Promise<string[]> =>
    discoverRepositories(
        await makeYamlDocumentStore(configDirectory).listRepositories(),
    ).tracked.map((entry) => entry.slug);

const runServerCommand = async (
    parsed: ParsedCli,
    factories: Required<CommandFactories>,
    output: CommandOutput,
    input: RunCommandInput,
): Promise<void> => {
    if (input.signal?.aborted) return;
    const token = makeLaunchToken();
    if (!isLoopbackHost(parsed.server.host))
        output.stderr(
            "WARNING: Ralphie is exposed on a non-loopback address. Anyone with the launch URL can access all server controls. Use a trusted network.\n",
        );
    const homeDirectory = input.homeDirectory ?? homedir();
    const configDirectory =
        parsed.options.configDirectory ??
        defaultConfigDirectory(input.environment ?? process.env, homeDirectory);
    const runsRoot = runsRootFor(input);
    const hub = makeServerChangeHub();
    const runs = makeRunManager({
        history: makeFileRunHistory(runsRoot),
        starter: serverRunStarter(factories, parsed.options, input),
        ids: makeIdGenerator(),
        clock: systemClock,
        changes: hub,
        listRepositories: () => trackedRepositories(configDirectory),
        notify: (message) => output.stderr(`${message}\n`),
    });
    const events = makeRunEventSource((repository, runId) =>
        join(
            repositoryRunsDirectory(runsRoot, repository),
            runId,
            "events.jsonl",
        ),
    );
    const reportsRoot = join(runsRoot, "..", "reports");
    const repairRoot = join(runsRoot, "..", "repair-workspaces");
    const repairWorkspace = makeReportWorkspace(
        repairRoot,
        CommandRunnerLive,
        makeGitWorkingTreeService(CommandRunnerLive),
    );
    const reports = makeProblemReports({
        store: makeReportStore(reportsRoot),
        tracker: makeProblemReportTracker(CommandRunnerLive),
        workspace: repairWorkspace,
        notify: (message) => output.stderr(`${message}\n`),
        clock: systemClock,
        ids: makeIdGenerator(),
        session: async (request) => {
            const runtime = makeLiveRuntime({
                progress: { emit: async () => {} },
                layout: makeRunLayout(
                    repairRoot,
                    request.report.id,
                    reportsRoot,
                ),
                skills: {
                    directory: BUNDLED_SKILLS_DIRECTORY,
                    labels: repositorySettingsSchema.parse({}).labels,
                },
            });
            return makeRepairSession(
                runtime.harness,
                (name) => (name === "opencode" ? "yolo" : "safe"),
                repairWorkspace.reviewDiff,
                nodeReviewEvidenceFiles,
            )(request);
        },
    });
    const reportsApi = makeReportsApi({
        reports,
        runs,
        events,
        version: BUILD_INFO.version,
        commit: BUILD_INFO.commitSha,
    });
    const runsApi = makeRunsApi({
        runs,
        events,
        changes: hub,
        clock: systemClock,
    });
    const repositoryApi = makeRepositoryServerApi({
        configDirectory,
        homeDirectory,
        version: BUILD_INFO.version,
        hasUnfinishedRun: (repository) => runs.hasUnfinishedRun(repository),
    });
    const api = async (request: Request): Promise<Response | undefined> => {
        const response =
            (await reportsApi(request)) ??
            (await runsApi(request)) ??
            (await repositoryApi(request));
        const path = new URL(request.url).pathname;
        if (
            response?.ok === true &&
            request.method !== "GET" &&
            path.startsWith("/api/repositories") &&
            !path.endsWith("/runs")
        )
            hub.publish({ type: "repositories" });
        return response;
    };
    const server = startHttpServer({ ...parsed.server, token, api });
    let lock: Awaited<ReturnType<typeof acquireRunLock>> | undefined;
    try {
        lock = await acquireRunLock(
            factories.makeRunLock(
                runHistoryLockPath(
                    input.environment ?? process.env,
                    input.homeDirectory ?? homedir(),
                ),
            ),
            {
                pid: process.pid,
                kind: "server",
                url: server.url,
                startedAt: systemClock.now().toISOString(),
            },
            (notice) => output.stderr(`${notice}\n`),
        );
        await runs.recover(await trackedRepositories(configDirectory));
        await reports.recover();
        const launch = `${server.url}?token=${token}`;
        output.stdout(`${launch}\n`);
        if (parsed.server.open)
            await openBrowser(launch, CommandRunnerLive).catch(() =>
                output.stderr(
                    "Could not open the browser; use the printed launch URL.\n",
                ),
            );
        await waitForShutdown(input.signal);
    } finally {
        try {
            await shutdownServerWork([runs.shutdown(), reports.shutdown()]);
        } finally {
            try {
                await server.stop();
            } finally {
                await lock?.release();
            }
        }
    }
};

/** Wait for all background work before releasing the server lock, preserving errors. */
const shutdownServerWork = async (
    work: readonly Promise<void>[],
): Promise<void> => {
    const results = await Promise.allSettled(work);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
};

const isLoopbackHost = (host: string): boolean =>
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host);

export const runCommand = async (
    args: ReadonlyArray<string> = Bun.argv.slice(2),
    input: RunCommandInput = {},
): Promise<void> => {
    const output = commandOutput(input.output);
    const parsed = parseCliArgs(args);
    if (parsed.help) {
        output.stdout(HELP_TEXT);
        return;
    }
    if (parsed.version) {
        output.stdout(
            parsed.options.json
                ? `${JSON.stringify(BUILD_INFO)}\n`
                : `${BUILD_INFO.version}\n`,
        );
        return;
    }

    const factories = resolveCommandFactories(input.factories);
    if (parsed.run) {
        await runServerCommand(parsed, factories, output, input);
        return;
    }
    if (parsed.models) {
        await runModelsCommand(
            factories,
            output,
            parsed.options.json ?? false,
            input.signal,
        );
        return;
    }
    if (parsed.init) {
        await runInitCommand(factories, output, parsed.options, input);
        return;
    }
    await runDrainCommand(factories, output, parsed.options, input);
};