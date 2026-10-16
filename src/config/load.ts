import { dirname, isAbsolute, join, resolve } from "node:path";

import type { z } from "zod";

import {
    parseRepositorySlug,
    type RepositoryArgument,
} from "../github/repository.ts";
import { RalphieError } from "../shared/error.ts";
import {
    applyOverrides,
    type ConfigMapping,
    formatConfigPath,
    isMapping,
    mergeMappings,
    parseSetOverride,
    type SetOverride,
} from "./overrides.ts";
import type { ConfigDocumentReader } from "./ports.ts";
import {
    assertNoStrayFiles,
    discoverRepositories,
    findTracked,
} from "./repositories.ts";
import {
    configFileSchema,
    type RepositorySettings,
    repositoryFileSchema,
    repositorySettingsSchema,
} from "./settings.ts";

export type LoadSettingsInput = {
    readonly reader: ConfigDocumentReader;
    /** The `--config` directory; the XDG location is used when absent. */
    readonly configDirectory?: string;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly homeDirectory: string;
    /** Resolves paths set by `--set`. */
    readonly currentDirectory: string;
    /** Raw `--set path=value` arguments, in command-line order. */
    readonly overrides: ReadonlyArray<string>;
    readonly repository: RepositoryArgument;
    /** The authenticated `gh` login; read only for a bare repository name. */
    readonly githubLogin: () => Promise<string>;
};

export type LoadedSettings = {
    readonly configDirectory: string;
    /** The resolved `owner/repo` slug. */
    readonly repository: string;
    readonly settings: RepositorySettings;
};

/** `$XDG_CONFIG_HOME/ralphie`, else `~/.config/ralphie`. */
export const defaultConfigDirectory = (
    environment: Readonly<Record<string, string | undefined>>,
    homeDirectory: string,
): string => {
    const xdg = environment.XDG_CONFIG_HOME;
    const base =
        xdg !== undefined && isAbsolute(xdg)
            ? xdg
            : join(homeDirectory, ".config");
    return join(base, "ralphie");
};

const missingConfiguration = (path: string, explicit: boolean): RalphieError =>
    new RalphieError({
        message: explicit
            ? `Configuration file not found: ${path}.`
            : `No configuration file found at ${path}. Run ralphie init to create one (see docs/configuration.md), or pass --config <dir>.`,
    });

const startsWith = (
    path: ReadonlyArray<PropertyKey>,
    prefix: ReadonlyArray<PropertyKey>,
): boolean =>
    prefix.length <= path.length &&
    prefix.every((segment, index) => String(path[index]) === String(segment));

const removedKeyMessages: Readonly<Record<string, string>> = {
    repos: "removed key; track a repository with repos/<owner>/<repo>.yaml instead",
    defaultOwner:
        "removed key; name the repository as owner/repo, or a bare name uses the gh login",
    "roles.preflight": "removed key; use roles.hand-off-verifier instead",
    "roles.decomposer": "removed key",
    "limits.maxDecompositionDepth": "removed key",
};

/** Keys that are valid, but only in the other kind of file. */
type PlacementHints = Readonly<Record<string, string>>;

const configFileHints: PlacementHints = Object.fromEntries(
    ["branch", "verify", "merge", "concurrency"].map((key) => [
        key,
        "belongs in repos/<owner>/<repo>.yaml",
    ]),
);

const repositoryFileHints: PlacementHints = Object.fromEntries(
    ["workspace", "maxIssuesInFlight"].map((key) => [
        key,
        "belongs in config.yaml",
    ]),
);

const issueLines = (
    issue: z.core.$ZodIssue,
    hints: PlacementHints,
): ReadonlyArray<{ path: PropertyKey[]; message: string }> => {
    if (issue.code === "unrecognized_keys") {
        return issue.keys.map((key) => ({
            path: [...issue.path, key],
            message:
                removedKeyMessages[
                    [...issue.path, key].map(String).join(".")
                ] ??
                (issue.path.length === 0 ? hints[key] : undefined) ??
                "unknown key",
        }));
    }
    const message =
        issue.code === "invalid_key"
            ? (issue.issues[0]?.message ?? issue.message)
            : issue.message;
    return [{ path: [...issue.path], message }];
};

const validate = <Schema extends z.ZodType>(
    schema: Schema,
    value: unknown,
    source: string,
    overrides: ReadonlyArray<SetOverride>,
    hints: PlacementHints = {},
): z.output<Schema> => {
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const lines = result.error.issues
        .flatMap((issue) => issueLines(issue, hints))
        .map((line) => {
            const fromSet = overrides.some((override) =>
                startsWith(line.path, override.path),
            );
            return `  ${formatConfigPath(line.path)}: ${line.message}${fromSet ? " (from --set)" : ""}`;
        });
    throw new RalphieError({
        message: `Invalid configuration in ${source}:\n${lines.join("\n")}`,
    });
};

/** Shared per-file shape and migration diagnostics for CLI and editor. */
export const validateConfigLayer = (
    content: unknown,
    kind: "config" | "repository",
    source: string,
): ConfigMapping => {
    const mapping = documentMapping(content, source);
    validate(
        kind === "config" ? configFileSchema : repositoryFileSchema,
        mapping,
        source,
        [],
        kind === "config" ? configFileHints : repositoryFileHints,
    );
    return mapping;
};

const resolveRepository = async (
    argument: RepositoryArgument,
    githubLogin: () => Promise<string>,
): Promise<string> => {
    if (argument.kind === "slug") return argument.slug.slug;
    return parseRepositorySlug(`${await githubLogin()}/${argument.name}`).slug;
};

const documentMapping = (content: unknown, path: string): ConfigMapping => {
    if (content === null || content === undefined) return {};
    if (isMapping(content)) return content;
    throw new RalphieError({
        message: `Invalid configuration in ${path}: the file must be a mapping of settings.`,
    });
};

const expandHome = (path: string, homeDirectory: string): string => {
    if (path === "~") return homeDirectory;
    if (path.startsWith("~/")) return join(homeDirectory, path.slice(2));
    return path;
};

/** Resolve one path setting against the directory of the layer that set it. */
const resolveSetting = (
    value: unknown,
    base: string,
    homeDirectory: string,
): unknown => {
    if (typeof value !== "string" || value.trim() === "") return value;
    const expanded = expandHome(value, homeDirectory);
    if (expanded.startsWith("~")) return expanded;
    return isAbsolute(expanded) ? expanded : resolve(base, expanded);
};

/** Make `workspace` and `skills.dir` absolute, relative to `base`. */
const resolvePaths = (
    layer: ConfigMapping,
    base: string,
    homeDirectory: string,
): ConfigMapping => {
    const { skills } = layer;
    return {
        ...layer,
        ...(layer.workspace === undefined
            ? {}
            : {
                  workspace: resolveSetting(
                      layer.workspace,
                      base,
                      homeDirectory,
                  ),
              }),
        ...(isMapping(skills) && skills.dir !== undefined
            ? {
                  skills: {
                      ...skills,
                      dir: resolveSetting(skills.dir, base, homeDirectory),
                  },
              }
            : {}),
    };
};

type FileLayer = {
    readonly path: string;
    readonly mapping: ConfigMapping;
};

const readLayer = async (
    reader: ConfigDocumentReader,
    path: string,
): Promise<FileLayer | undefined> => {
    const document = await reader.read(path);
    if (!document.found) return undefined;
    return { path, mapping: documentMapping(document.content, path) };
};

/**
 * Load the configuration for one run. Precedence, lowest first: built-in
 * defaults, `config.yaml`, the repository's file under `repos/`, then `--set`.
 */
export const loadSettings = async (
    input: LoadSettingsInput,
): Promise<LoadedSettings> => {
    const { reader, homeDirectory } = input;
    const configDirectory =
        input.configDirectory ??
        defaultConfigDirectory(input.environment, homeDirectory);
    const global = await readLayer(
        reader,
        join(configDirectory, "config.yaml"),
    );
    if (global === undefined) {
        throw missingConfiguration(
            join(configDirectory, "config.yaml"),
            input.configDirectory !== undefined,
        );
    }
    const overrides = input.overrides.map((text) =>
        parseSetOverride(text, reader.parseValue),
    );
    validateConfigLayer(global.mapping, "config", global.path);
    const repository = await resolveRepository(
        input.repository,
        input.githubLogin,
    );
    const repositoriesDirectory = join(configDirectory, "repos");
    const discovery = discoverRepositories(
        await reader.listFiles(repositoriesDirectory),
    );
    assertNoStrayFiles(discovery, repositoriesDirectory);
    const tracked = findTracked(discovery, repository, repositoriesDirectory);
    const repositoryPath = join(repositoriesDirectory, tracked.file);
    const local = await readLayer(reader, repositoryPath);
    if (local === undefined) {
        throw missingConfiguration(repositoryPath, true);
    }
    validateConfigLayer(local.mapping, "repository", local.path);
    const layered = mergeMappings(
        resolvePaths(global.mapping, configDirectory, homeDirectory),
        resolvePaths(local.mapping, dirname(repositoryPath), homeDirectory),
    );
    // Applying the overrides to the file settings rejects a path that runs
    // through a non-mapping; the values themselves resolve against the cwd.
    applyOverrides(layered, overrides);
    const merged = mergeMappings(
        layered,
        resolvePaths(
            applyOverrides({}, overrides),
            input.currentDirectory,
            homeDirectory,
        ),
    );
    return {
        configDirectory,
        repository,
        settings: validate(
            repositorySettingsSchema,
            merged,
            `${repositoryPath} (merged with ${global.path})`,
            overrides,
        ),
    };
};