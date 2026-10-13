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
import { intakeOrdering } from "./config/settings.ts";
import { handOffLabelsFrom } from "./issues/domain/hand-off.ts";
import { yamlConfigDocumentReader } from "./config/adapters/yaml-file.ts";
import { makeGitHubViewerService } from "./github/adapters/viewer.ts";
import { CommandRunnerLive } from "./process/adapters/command-runner.ts";
import {
    makeProgressCoordinator,
    type ProgressCoordinator,
    type ProgressCoordinatorOptions,
} from "./progress/adapters/coordinator.ts";
import { type ProgressRenderMode } from "./progress/adapters/progress.ts";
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
} from "./harness/app/startup-checks.ts";
import type { ProgressReporterService } from "./progress/ports.ts";
import { exitCodeForError, RalphieExitCode } from "./workflow/exit-code.ts";
import { issueWorkflow } from "./workflow/workflow.ts";
import type { IssueWorkflow, WorkflowOptions } from "./workflow/ports.ts";
import { BUILD_INFO } from "./build-info.ts";
import { makeRunEventLog } from "./run/adapters/event-log.ts";
import type { RunControl, RunEventLog, RunLayout } from "./run/ports.ts";
import { makeRunLayout, runHistoryDirectory } from "./run/adapters/layout.ts";
import { pruneRunHistory } from "./run/adapters/run-history.ts";
import { RalphieError, errorMessage } from "./shared/error.ts";

const cliOptions = {
    config: { type: "string" },
    set: { type: "string", multiple: true },
    output: { type: "string" },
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
    readonly init: boolean;
    readonly models: boolean;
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
    };
};

/** Parse the public `ralphie [owner/]repository [options]` command line. */
export const parseCliArgs = (args: ReadonlyArray<string>): ParsedCli => {
    rejectRemovedFlags(args);
    const parsed = parseArgs({
        args: [...args],
        options: cliOptions,
        allowPositionals: true,
        strict: true,
    });
    if (parsed.positionals.length > 1) {
        throw new Error(`Unexpected argument: ${parsed.positionals[1]}`);
    }

    const values = parsed.values as Record<string, unknown>;
    const init = parsed.positionals[0] === "init";
    const models = parsed.positionals[0] === "models";
    if (models && (values.config !== undefined || values.set !== undefined)) {
        throw new Error(
            "ralphie models does not accept --config or --set; it queries every supported harness on PATH.",
        );
    }
    return {
        init,
        models,
        help: asBoolean(values, "help"),
        version: asBoolean(values, "version"),
        options: parseCliOptions(
            values,
            init || models ? undefined : parsed.positionals[0],
        ),
    };
};

export type CliTerminalInfo = {
    readonly isInteractive: boolean;
    readonly isCI: boolean;
    readonly width: number;
};

export const terminalInfo = (): CliTerminalInfo => ({
    isInteractive:
        process.stdin.isTTY === true && process.stderr.isTTY === true,
    isCI: process.env.CI === "true" || process.env.CI === "1",
    width: process.stderr.columns ?? 80,
});

const resolveProgressMode = (
    config: ResolvedRalphieConfig,
    terminal: CliTerminalInfo,
): ProgressRenderMode => {
    if (config.json) return "json";
    if (terminal.isInteractive && !terminal.isCI && process.stderr.isTTY) {
        return "interactive";
    }
    return "plain";
};

export const HELP_TEXT = `Usage: ralphie [owner/]repository [options]
       ralphie init [--config <dir>]
       ralphie models [--output json]

Turn open GitHub issues into reviewed commits through coding-agent harnesses.

The repository is owner/name or a GitHub HTTPS or SSH clone URL. A bare name
takes its owner from the gh login. The repository must be tracked: it needs a
repos/<owner>/<repo>.yaml file in the config directory. Every other setting
comes from config.yaml and that file. \`ralphie init\` finds the harnesses on
PATH and writes a starter config.yaml and an empty repos/ directory, never
overwriting an existing config.yaml. \`ralphie models\` lists models from every
supported harness on PATH, without a repository or config. Unavailable harnesses are
reported separately.

Options:
      --config <dir>           Directory holding config.yaml and repos/
                               (default $XDG_CONFIG_HOME/ralphie, else ~/.config/ralphie)
      --set <path=value>       Override a config key for this run (repeatable), for example
                               --set limits.reviewRounds=3 or --set intake.sort=updated:desc
      --output <mode>          Output: default (TUI on a terminal, plain when piped) or json
  -h, --help                   Show this help
  -v, --version                Show version (use --output json for build metadata)

Environment:
  XDG_CONFIG_HOME              Base directory for the default config directory (default ~/.config)
  GH_TOKEN                     GitHub.com token for gh (preferred)
  GITHUB_TOKEN                 Fallback GitHub.com token alias for gh
                               Interactive \`gh auth login\` or a mounted GitHub CLI profile is not required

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
    readonly terminal?: CliTerminalInfo;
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

/** Lay out this run in run history and prune runs beyond the history limit. */
const prepareRunHistory = async (
    config: ResolvedRalphieConfig,
    input: RunCommandInput,
    runId: string,
): Promise<RunLayout> => {
    const layout = makeRunLayout(
        config.settings.workspace,
        runId,
        runHistoryDirectory(
            input.environment ?? process.env,
            input.homeDirectory ?? homedir(),
        ),
    );
    await pruneRunHistory({
        directory: layout.runsDirectory,
        currentRunId: runId,
    });
    return layout;
};

const eventLogFor = (layout: RunLayout): RunEventLog =>
    makeRunEventLog({ path: layout.eventLogPath });

const makeCommandCoordinator = (
    config: ResolvedRalphieConfig,
    terminal: CliTerminalInfo,
    runId: string,
    factory: NonNullable<CommandFactories["makeCoordinator"]>,
    output: CommandOutput,
    eventLog: RunEventLog,
    eventLogPath: string,
): ProgressCoordinator =>
    factory({
        mode: resolveProgressMode(config, terminal),
        width: () => process.stderr.columns ?? terminal.width,
        write: config.json ? output.stdout : output.stderr,
        colors: terminal.isInteractive && !terminal.isCI,
        runId,
        eventLog,
        eventLogPath,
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

/** The mapped agent-ready label plus every configured `intake.requireLabels`. */
const agentReadyLabels = (
    settings: ResolvedRalphieConfig["settings"],
): ReadonlyArray<string> => [
    ...new Set([
        settings.labels["ready-for-agent"],
        ...settings.intake.requireLabels,
    ]),
];

const workflowOptionsFor = (
    config: ResolvedRalphieConfig,
    input: RunCommandInput,
    runId: string,
    control?: RunControl,
): WorkflowOptions => {
    const { settings } = config;
    return {
        repo: config.repo,
        ...(settings.branch === undefined ? {} : { branch: settings.branch }),
        issueFilters: {
            labels: agentReadyLabels(settings),
            ...intakeOrdering(settings.intake.sort),
        },
        verificationCommands: settings.verify,
        implementationAttempts: settings.limits.implementationAttempts,
        reviewRounds: settings.limits.reviewRounds,
        verificationFixes: settings.limits.verificationFixes,
        roles: config.roles,
        sessionLimits: {
            editTimeoutMs: settings.limits.sessionTimeoutMinutes.edit * 60_000,
            readOnlyTimeoutMs:
                settings.limits.sessionTimeoutMinutes.readOnly * 60_000,
            ...(settings.limits.maxBudgetUsd === undefined
                ? {}
                : { maxBudgetUsd: settings.limits.maxBudgetUsd }),
        },
        workspace: settings.workspace,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(control === undefined ? {} : { control }),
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

/** Fail fast, naming the fix, when the configured harnesses cannot run. */
const runStartupChecks = async (
    config: ResolvedRalphieConfig,
    check: HarnessStartupChecker,
    progress: ProgressReporterService,
): Promise<void> => {
    const report = await check({
        roles: config.roles,
        maxBudgetUsd: config.settings.limits.maxBudgetUsd,
        triageEnabled: config.settings.triage.enabled,
        experimentalHarnesses: HARNESS_NAMES.filter(
            (name) => config.settings.harnesses[name]?.experimental === true,
        ),
    });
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
            "Run it with: ralphie owner/repository",
            "",
        ].join("\n"),
    );
};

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
    const config = await resolveRalphieConfig(
        parsed.options,
        configSourcesFor(input, factories.githubLogin),
    );

    const terminal = input.terminal ?? terminalInfo();
    const runId = crypto.randomUUID();
    const layout = await prepareRunHistory(config, input, runId);
    const runEventLog = eventLogFor(layout);
    let coordinator: ProgressCoordinator | undefined;
    let runtime: CommandRuntime | undefined;
    let commandError: Error | undefined;

    try {
        coordinator = makeCommandCoordinator(
            config,
            terminal,
            runId,
            factories.makeCoordinator,
            output,
            runEventLog,
            layout.eventLogPath,
        );
        await runStartupChecks(
            config,
            factories.checkHarnesses,
            coordinator.progress,
        );
        runtime = factories.makeRuntime({
            progress: coordinator.progress,
            layout,
            sessionListener: coordinator.sessionListener,
            skills: skillSettingsFor(config),
        });
        await factories.runWorkflow(
            workflowOptionsFor(config, input, runId, coordinator.control),
            runtime,
        );
        process.exitCode = RalphieExitCode.Success;
    } catch (error) {
        commandError = commandErrorFor(
            error,
            input.signal ?? new AbortController().signal,
        );
        throw commandError;
    } finally {
        await disposeCommandResources(runtime, coordinator, commandError);
        runEventLog.close();
    }
};