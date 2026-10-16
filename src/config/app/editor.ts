import { join, relative, sep } from "node:path";
import { loadSettings, validateConfigLayer } from "../load.ts";
import { configDocumentName } from "../document-name.ts";
import {
    repositorySettingsSchema,
    type RepositorySettings,
} from "../settings.ts";
import { resolveRoleAssignments } from "../../harness/app/roles.ts";
import { UNVERIFIED_HARNESSES } from "../../harness/ports.ts";
import { discoverRepositories, assertNoStrayFiles } from "../repositories.ts";
import { parseRepositorySlug } from "../../github/repository.ts";
import type { ConfigDocumentStore, ConfigDocumentReader } from "../ports.ts";
import { errorMessage } from "../../shared/error.ts";
import { changedSettings, type SettingChange } from "./settings-scope.ts";

export type ConfigDiagnostic = {
    readonly file: string;
    readonly message: string;
};
export type ConfigValidation = {
    readonly valid: boolean;
    readonly diagnostics: ReadonlyArray<ConfigDiagnostic>;
    readonly changes: ReadonlyArray<SettingChange>;
};
export type ConfigEditorDependencies = {
    readonly store: ConfigDocumentStore;
    readonly configDirectory: string;
    readonly homeDirectory: string;
};

/** A proposed document overlays the same reader used by production resolution. */
const readerFor = (
    input: ConfigEditorDependencies,
    candidate?: { file: string; text: string },
): ConfigDocumentReader => ({
    read: async (path) => {
        const name = relative(input.configDirectory, path)
            .split(sep)
            .join("/")
            .replace(/\.yaml$/, "");
        configDocumentName(name);
        const stored =
            candidate?.file === name ? candidate : await input.store.read(name);
        return stored === undefined
            ? { found: false }
            : { found: true, content: input.store.parse(stored.text) };
    },
    listFiles: async () => input.store.listRepositories(),
    parseValue: input.store.parse,
});

export const resolveEditorSettings = async (
    input: ConfigEditorDependencies,
    repository: string,
    candidate?: { file: string; text: string },
) =>
    loadSettings({
        reader: readerFor(input, candidate),
        configDirectory: input.configDirectory,
        environment: {},
        homeDirectory: input.homeDirectory,
        currentDirectory: input.configDirectory,
        overrides: [],
        repository: { kind: "slug", slug: parseRepositorySlug(repository) },
        githubLogin: async () => {
            throw new Error("A full slug is required.");
        },
    });

const validateShape = (
    input: ConfigEditorDependencies,
    file: string,
    text: string,
): unknown => {
    return validateConfigLayer(
        input.store.parse(text),
        file === "config" ? "config" : "repository",
        file,
    );
};

const validateGlobalDefaults = (
    file: string,
    content: unknown,
): ConfigDiagnostic[] => {
    const result = repositorySettingsSchema.safeParse(content);
    return result.success
        ? []
        : [
              {
                  file,
                  message: result.error.issues
                      .map(
                          (issue) =>
                              `${issue.path.join(".")}: ${issue.message}`,
                      )
                      .join("\n"),
              },
          ];
};

/**
 * The editor's form of the startup check: a role that uses an unverified
 * harness is an error until `harnesses.<name>.experimental` opts in. The
 * message starts with that key path so the form can link to its toggle.
 */
export const unverifiedHarnessMessages = (
    settings: RepositorySettings,
): string[] => {
    const used = new Map<string, string[]>();
    for (const [role, assignment] of Object.entries(
        resolveRoleAssignments(settings),
    )) {
        if (role === "triager" && !settings.triage.enabled) continue;
        used.set(assignment.harness, [
            ...(used.get(assignment.harness) ?? []),
            role,
        ]);
    }
    return UNVERIFIED_HARNESSES.filter(
        (harness) =>
            used.has(harness) &&
            settings.harnesses[harness as keyof typeof settings.harnesses]
                ?.experimental !== true,
    ).map(
        (harness) =>
            `harnesses.${harness}.experimental: Harness ${harness} has not been verified against a live model yet. Set harnesses.${harness}.experimental: true to use it anyway, or assign its roles (${used.get(harness)!.join(", ")}) to another harness with roles.default or roles.<role>.`,
    );
};

/** Adds each message once per file, since layered repositories repeat the same problem. */
const addUnique = (
    diagnostics: ConfigDiagnostic[],
    file: string,
    messages: ReadonlyArray<string>,
): void => {
    for (const message of messages)
        if (
            !diagnostics.some(
                (known) => known.file === file && known.message === message,
            )
        )
            diagnostics.push({ file, message });
};

const validateMerged = async (
    input: ConfigEditorDependencies,
    file: string,
    text: string,
    content: unknown,
    diagnostics: ConfigDiagnostic[],
): Promise<void> => {
    const record = (source: string, error: unknown) =>
        diagnostics.push({ file: source, message: errorMessage(error) });
    const discovery = discoverRepositories(
        await input.store.listRepositories(),
    );
    try {
        assertNoStrayFiles(discovery, join(input.configDirectory, "repos"));
    } catch (error) {
        record(file, error);
    }
    for (const slug of discovery.ambiguous) {
        for (const entry of discovery.tracked.filter(
            (entry) => entry.slug.toLowerCase() === slug,
        ))
            record(
                `repos/${entry.slug}`,
                new Error(
                    `Repository ${entry.slug} is tracked by files that differ only in case.`,
                ),
            );
    }
    if (diagnostics.length > 0) return;
    const repositories =
        file === "config"
            ? discovery.tracked
            : discovery.tracked.filter(
                  (entry) => `repos/${entry.slug}` === file,
              );
    for (const repository of repositories) {
        try {
            const { settings } = await resolveEditorSettings(
                input,
                repository.slug,
                { file, text },
            );
            addUnique(diagnostics, file, unverifiedHarnessMessages(settings));
        } catch (error) {
            record(file, error);
        }
    }
    if (file === "config" && repositories.length === 0)
        diagnostics.push(...validateGlobalDefaults(file, content));
};

export const validateEditorDocument = async (
    input: ConfigEditorDependencies,
    file: string,
    text: string,
): Promise<ConfigValidation> => {
    const diagnostics: ConfigDiagnostic[] = [];
    const record = (source: string, error: unknown) =>
        diagnostics.push({ file: source, message: errorMessage(error) });
    let content: unknown;
    try {
        content = validateShape(input, file, text);
    } catch (error) {
        record(file, error);
    }
    if (diagnostics.length === 0)
        await validateMerged(input, file, text, content, diagnostics);
    let previous: unknown;
    try {
        const stored = await input.store.read(file);
        previous = stored === undefined ? {} : input.store.parse(stored.text);
    } catch {
        previous = {};
    }
    return {
        valid: diagnostics.length === 0,
        diagnostics,
        changes: changedSettings(previous, content),
    };
};