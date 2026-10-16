import { afterEach } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
    runCommand,
    type CommandFactories,
    type RunCommandInput,
} from "../../src/command.ts";
import type { WorkflowOptions } from "../../src/workflow/ports.ts";
import { makeFakeRunLockStore } from "./run-lock-fake.ts";
import { makeTestProgressRecorder } from "./progress-recorder.ts";

const directories: string[] = [];

afterEach(async () => {
    for (const directory of directories.splice(0)) {
        await rm(directory, { recursive: true, force: true });
    }
});

/** A temporary directory removed after the current test. */
export const temporaryDirectory = async (): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), "ralphie-config-"));
    directories.push(directory);
    return directory;
};

/** Write `content` to `relativePath` under a fresh temporary directory. */
export const writeTemporaryFile = async (
    content: string,
    relativePath = "config.yaml",
): Promise<string> => {
    const path = join(await temporaryDirectory(), relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    return path;
};

/** Repositories every config directory tracks unless a test says otherwise. */
const DEFAULT_TRACKED = ["owner/repository", "acme/api", "acme/web"];

/**
 * A config directory holding `config.yaml` and a `repos/<owner>/<repo>.yaml`
 * per tracked repository. The default repositories get empty files; the
 * `repositories` map adds or replaces files by `owner/repo` slug.
 */
export const writeConfigDirectory = async (
    config: string,
    repositories: Readonly<Record<string, string>> = {},
): Promise<string> => {
    const directory = await temporaryDirectory();
    await writeFile(join(directory, "config.yaml"), config);
    const files = {
        ...Object.fromEntries(DEFAULT_TRACKED.map((slug) => [slug, ""])),
        ...repositories,
    };
    for (const [slug, content] of Object.entries(files)) {
        const path = join(directory, "repos", `${slug}.yaml`);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content);
    }
    return directory;
};

/** Fakes for everything after configuration, recording the workflow options. */
export const recordingFactories = (
    record: (options: WorkflowOptions) => void,
    overrides: CommandFactories = {},
): CommandFactories => ({
    makeCoordinator: () => ({
        progress: makeTestProgressRecorder([]),
        sessionListener: () => {},
        dispose: async () => {},
    }),
    checkHarnesses: async () => ({ errors: [], warnings: [] }),
    makeRuntime: () => ({}) as never,
    makeRunLock: () => makeFakeRunLockStore(),
    runWorkflow: async (options) => {
        record(options);
        return {
            runId: options.runId,
            outcomes: [],
            counts: {
                completed: 0,
                "awaiting-merge": 0,
                "hand-off": 0,
                interrupted: 0,
                skipped: 0,
                deferred: 0,
                failed: 0,
            },
        };
    },
    githubLogin: async () => {
        throw new Error("unexpected gh login lookup");
    },
    ...overrides,
});

/**
 * Run the command with an isolated environment and return the options the
 * workflow received. No real config location or gh login is consulted.
 */
export const workflowOptionsFor = async (
    args: ReadonlyArray<string>,
    input: Omit<RunCommandInput, "factories"> & {
        readonly factories?: CommandFactories;
    } = {},
): Promise<WorkflowOptions> => {
    let captured: WorkflowOptions | undefined;
    try {
        await runCommand(args, {
            environment: {},
            homeDirectory: "/nonexistent/ralphie-test-home",
            output: { stdout: () => {}, stderr: () => {} },
            ...input,
            factories: recordingFactories((options) => {
                captured = options;
            }, input.factories),
        });
    } finally {
        process.exitCode = 0;
    }
    if (captured === undefined) throw new Error("workflow did not run");
    return captured;
};

/** Run the command and return the error it rejects with. */
export const workflowErrorFor = async (
    args: ReadonlyArray<string>,
    input: Parameters<typeof workflowOptionsFor>[1] = {},
): Promise<Error> =>
    await workflowOptionsFor(args, input).then(
        () => {
            throw new Error("expected the command to reject");
        },
        (caught: unknown) => caught as Error,
    );