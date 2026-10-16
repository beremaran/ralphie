import { join } from "node:path";

import {
    HARNESS_NAMES,
    HARNESSES_WITHOUT_SAFE_MODE,
    type HarnessName,
    type HarnessProbe,
    UNVERIFIED_HARNESSES,
} from "../harness/ports.ts";
import { BUILD_INFO } from "../build-info.ts";
import { RalphieError } from "../shared/error.ts";
import { applyModeline } from "./modeline.ts";
import type { ConfigDocumentWriter } from "./ports.ts";

const harnessSection = (harness: string): ReadonlyArray<string> =>
    HARNESSES_WITHOUT_SAFE_MODE.includes(harness)
        ? [
              `# ${harness} has no sandbox, so editing roles must run as yolo.`,
              ...(UNVERIFIED_HARNESSES.includes(harness)
                  ? [
                        `# ${harness} is not verified against a live model yet;`,
                        "# uncomment experimental to opt in.",
                    ]
                  : []),
              "harnesses:",
              `  ${harness}:`,
              "    approval: yolo",
              ...(UNVERIFIED_HARNESSES.includes(harness)
                  ? ["# experimental: true"]
                  : []),
              "# model:",
              "# effort:",
          ]
        : [
              "# harnesses:",
              `#   ${harness}:`,
              "#     model:",
              "#     effort:",
              "#     approval: safe  # or yolo, which skips the harness sandbox",
          ];

/** The commented starter `config.yaml` for the harnesses found on PATH. */
export const renderInitConfig = (
    detected: ReadonlyArray<string>,
    version: string = BUILD_INFO.version,
): string => {
    const [primary, secondary] = detected;
    if (primary === undefined) {
        throw new RalphieError({
            message: `No supported harness found on PATH (looked for ${HARNESS_NAMES.join(", ")}). Install one, then run ralphie init again.`,
        });
    }
    const body = [
        "# Ralphie configuration, written by `ralphie init`.",
        "# Every key is documented in docs/configuration.md.",
        `# Harnesses found on PATH: ${detected.join(", ")}.`,
        "#",
        "# This file holds the global settings and the defaults every repository",
        "# inherits. Track a repository by creating repos/<owner>/<repo>.yaml next",
        "# to it; a repository file may override the settings below and also sets",
        "# branch, verify, merge and concurrency.",
        "",
        "# Root directory for repository checkouts. Ralphie deletes it, so use a",
        "# path dedicated to Ralphie.",
        "# workspace: ~/.ralphie",
        "",
        "# How many issues may be in flight across all repositories.",
        "# maxIssuesInFlight: 4",
        "",
        "# Which harness runs each role. `default` covers every role; name a role",
        "# (implementer, reviewer, ...) to give it another harness.",
        "roles:",
        `  default: ${primary}`,
        ...(secondary === undefined ? [] : [`# reviewer: ${secondary}`]),
        "",
        "# Per-harness model, effort and approval. Without a model the harness",
        "# uses its own default.",
        ...harnessSection(primary),
        "",
        "# Run history kept under the state directory.",
        "# history:",
        "#   autoCleanup: true",
        "#   keep: 20",
        "",
    ].join("\n");
    return applyModeline(body, {
        schema: "config",
        version,
        addIfMissing: true,
    });
};

export type InitResult = {
    readonly path: string;
    readonly repositoriesDirectory: string;
    readonly detected: ReadonlyArray<HarnessName>;
};

export type InitDependencies = {
    readonly probe: Pick<HarnessProbe, "installed">;
    readonly writer: ConfigDocumentWriter;
};

/** Detect installed harnesses and write the starter config, never overwriting. */
export const initializeConfig = async (
    { probe, writer }: InitDependencies,
    directory: string,
): Promise<InitResult> => {
    const probed = await Promise.all(
        HARNESS_NAMES.map(
            async (name) => [name, await probe.installed(name)] as const,
        ),
    );
    const detected = probed.flatMap(([name, result]) =>
        result.ok ? [name] : [],
    );
    const path = join(directory, "config.yaml");
    const created = await writer.createIfAbsent(
        path,
        renderInitConfig(detected),
    );
    if (!created) {
        throw new RalphieError({
            message: `Configuration file ${path} already exists; ralphie init never overwrites it.`,
        });
    }
    const repositoriesDirectory = join(directory, "repos");
    await writer.ensureDirectory(repositoriesDirectory);
    return { path, repositoriesDirectory, detected };
};