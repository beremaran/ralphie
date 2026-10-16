import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { IssueOrder, IssueSort } from "../src/github/domain.ts";
import { yamlConfigDocumentReader } from "../src/config/adapters/yaml-file.ts";
import { loadSettings } from "../src/config/load.ts";
import type { ConfigDocumentReader } from "../src/config/ports.ts";
import { parseRepositoryArgument } from "../src/github/repository.ts";
import { resolveRalphieConfig } from "../src/options.ts";
import {
    temporaryDirectory,
    workflowErrorFor,
    workflowOptionsFor,
    writeConfigDirectory,
} from "./shared/config-fixture.ts";

describe("configuration file", () => {
    test("supplies every run setting for `ralphie owner/repo`", async () => {
        const config = await writeConfigDirectory(
            `
workspace: /tmp/ralphie-config-test
intake:
  requireLabels: [backend, ready]
  sort: updated:desc
limits:
  implementationAttempts: 4
  reviewRounds: 2
  verificationFixes: 6
`,
            {
                "acme/api": `
branch: develop
verify:
  - bun run check
  - bun test
`,
            },
        );

        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);

        expect(options).toMatchObject({
            repo: "acme/api",
            branch: "develop",
            workspace: "/tmp/ralphie-config-test",
            issueFilters: {
                labels: ["ready-for-agent", "backend", "ready"],
                sort: IssueSort.Updated,
                order: IssueOrder.Descending,
            },
            implementationAttempts: 4,
            reviewRounds: 2,
            verificationFixes: 6,
            verificationCommands: ["bun run check", "bun test"],
        });
    });

    test("applies built-in defaults to an empty file", async () => {
        const config = await writeConfigDirectory("");

        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);

        expect(options).toMatchObject({
            repo: "acme/api",
            workspace: "~/.ralphie",
            issueFilters: {
                labels: ["ready-for-agent"],
                sort: IssueSort.Created,
                order: IssueOrder.Ascending,
            },
            implementationAttempts: 3,
            reviewRounds: 5,
            verificationFixes: 5,
            verificationCommands: [],
        });
        expect(options.branch).toBeUndefined();
    });
});

describe("precedence", () => {
    const layered = () =>
        writeConfigDirectory(
            `
intake:
  requireLabels: [backend]
  sort: updated:desc
limits:
  reviewRounds: 4
  verificationFixes: 4
`,
            {
                "acme/api": `
branch: develop
intake:
  requireLabels: [api]
limits:
  reviewRounds: 2
`,
            },
        );

    test("a repository file overrides config.yaml settings for its repository only", async () => {
        const config = await layered();

        const api = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);
        const web = await workflowOptionsFor([
            "drain",
            "acme/web",
            "--config",
            config,
        ]);

        expect(api).toMatchObject({
            branch: "develop",
            issueFilters: {
                labels: ["ready-for-agent", "api"],
                sort: IssueSort.Updated,
            },
            reviewRounds: 2,
            verificationFixes: 4,
        });
        expect(web).toMatchObject({
            issueFilters: {
                labels: ["ready-for-agent", "backend"],
                sort: IssueSort.Updated,
            },
            reviewRounds: 4,
            verificationFixes: 4,
        });
        expect(web.branch).toBeUndefined();
    });

    test("matches the repository file regardless of letter case", async () => {
        const config = await layered();

        const options = await workflowOptionsFor([
            "drain",
            "https://github.com/ACME/API.git",
            "--config",
            config,
        ]);

        expect(options).toMatchObject({ repo: "ACME/API", branch: "develop" });
    });

    test("--set overrides any key, winning over the repository file", async () => {
        const config = await layered();

        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
            "--set",
            "limits.reviewRounds=7",
            "--set",
            "intake.requireLabels=[urgent, backend]",
            "--set",
            "workspace=/tmp/one-off",
        ]);

        expect(options).toMatchObject({
            reviewRounds: 7,
            issueFilters: { labels: ["ready-for-agent", "urgent", "backend"] },
            workspace: "/tmp/one-off",
        });
    });

    test("--set reaches repository-only keys", async () => {
        const config = await layered();

        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
            "--set",
            "branch=release",
            "--set",
            'verify=["make test"]',
        ]);

        expect(options).toMatchObject({
            branch: "release",
            verificationCommands: ["make test"],
        });
    });
});

describe("repository resolution", () => {
    test("a bare name falls back to the gh login", async () => {
        const config = await writeConfigDirectory("{}", { "octocat/api": "" });
        let lookups = 0;

        const options = await workflowOptionsFor(
            ["drain", "api", "--config", config],
            {
                factories: {
                    githubLogin: async () => {
                        lookups += 1;
                        return "octocat";
                    },
                },
            },
        );

        expect(options.repo).toBe("octocat/api");
        expect(lookups).toBe(1);
    });

    test("owner/repo and clone URLs never ask gh", async () => {
        const config = await writeConfigDirectory("{}", {
            "globex/api": "",
            "globex/web": "",
        });

        for (const [argument, repo] of [
            ["globex/api", "globex/api"],
            ["git@github.com:globex/web.git", "globex/web"],
        ] as const) {
            const options = await workflowOptionsFor([
                "drain",
                argument,
                "--config",
                config,
            ]);
            expect(options.repo).toBe(repo);
        }
    });

    test("rejects an invalid repository before reading config", async () => {
        const error = await workflowErrorFor(["drain", "not a repo"]);

        expect(error.message).toBe(
            "Invalid GitHub repository: not a repo. Expected owner/repository.",
        );
    });
});

describe("tracked repositories", () => {
    test("rejects a repository without a file under repos/", async () => {
        const config = await writeConfigDirectory("{}");

        const error = await workflowErrorFor([
            "drain",
            "acme/unknown",
            "--config",
            config,
        ]);

        expect(error.message).toBe(
            `Repository acme/unknown is not tracked. Create ${join(config, "repos")}/acme/unknown.yaml (an empty file is enough) to track it.`,
        );
    });

    test("an empty repository file is valid", async () => {
        const config = await writeConfigDirectory("{}", { "acme/empty": "" });

        const options = await workflowOptionsFor([
            "drain",
            "acme/empty",
            "--config",
            config,
        ]);

        expect(options.repo).toBe("acme/empty");
    });

    test("two files differing only in case block both repositories", async () => {
        const files = ["Acme/Api.yaml", "acme/api.yaml"];
        const reader: ConfigDocumentReader = {
            ...yamlConfigDocumentReader,
            read: async () => ({ found: true, content: {} }),
            listFiles: async () => files,
        };

        for (const argument of ["Acme/Api", "acme/api"]) {
            const error = await loadSettings({
                reader,
                configDirectory: "/config",
                environment: {},
                homeDirectory: "/home",
                currentDirectory: "/cwd",
                overrides: [],
                repository: parseRepositoryArgument(argument),
                githubLogin: async () => "octocat",
            }).then(
                () => new Error("expected loading to fail"),
                (caught: unknown) => caught as Error,
            );

            expect(error.message).toContain("differ only in case");
            expect(error.message).toContain("Acme/Api.yaml");
        }
    });

    test("any other YAML file under repos/ is an error", async () => {
        for (const stray of [
            "acme/api.yml",
            "acme/nested/api.yaml",
            "top-level.yaml",
        ]) {
            const config = await writeConfigDirectory("{}");
            await mkdir(dirname(join(config, "repos", stray)), {
                recursive: true,
            });
            await writeFile(join(config, "repos", stray), "");

            const error = await workflowErrorFor([
                "drain",
                "acme/web",
                "--config",
                config,
            ]);

            expect(error.message).toContain("Unexpected YAML files");
            expect(error.message).toContain(stray);
        }
    });

    test("ignores files that are not YAML", async () => {
        const config = await writeConfigDirectory("{}");
        await writeFile(join(config, "repos", "README.md"), "notes");
        await writeFile(join(config, "repos", "acme", "api.yaml.bak"), "");

        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);

        expect(options.repo).toBe("acme/api");
    });
});

describe("new keys", () => {
    const sources = {
        reader: yamlConfigDocumentReader,
        environment: {},
        homeDirectory: "/nonexistent/ralphie-test-home",
        currentDirectory: "/nonexistent/ralphie-test-cwd",
        githubLogin: async () => "octocat",
    };

    test("defaults", async () => {
        const configDirectory = await writeConfigDirectory("");

        const { settings } = await resolveRalphieConfig(
            { repo: "acme/api", configDirectory },
            sources,
        );

        expect(settings).toMatchObject({
            maxIssuesInFlight: 4,
            merge: "auto",
            concurrency: 1,
            history: { autoCleanup: true, keep: 20 },
        });
    });

    test("are accepted where they belong and layered", async () => {
        const configDirectory = await writeConfigDirectory(
            "maxIssuesInFlight: 8\nhistory:\n  keep: 5\n  autoCleanup: false\n",
            {
                "acme/api":
                    "merge: human\nconcurrency: 3\nhistory:\n  keep: 7\n",
            },
        );

        const { settings } = await resolveRalphieConfig(
            { repo: "acme/api", configDirectory },
            sources,
        );

        expect(settings).toMatchObject({
            maxIssuesInFlight: 8,
            merge: "human",
            concurrency: 3,
            history: { autoCleanup: false, keep: 7 },
        });
    });

    test("count keys must be positive integers", async () => {
        const global = await writeConfigDirectory(
            "maxIssuesInFlight: 0\nhistory:\n  keep: 1.5\n",
        );
        const globalError = await workflowErrorFor([
            "drain",
            "acme/api",
            "--config",
            global,
        ]);
        expect(globalError.message).toContain("  maxIssuesInFlight: Too small");
        expect(globalError.message).toContain("  history.keep: Invalid input");

        const local = await writeConfigDirectory("", {
            "acme/api": "concurrency: -1\nmerge: sometimes\n",
        });
        const localError = await workflowErrorFor([
            "drain",
            "acme/api",
            "--config",
            local,
        ]);
        expect(localError.message).toContain("  concurrency: Too small");
        expect(localError.message).toContain("  merge: Invalid option");
    });
});

describe("failure scope", () => {
    test("an invalid repository file fails only that repository", async () => {
        const config = await writeConfigDirectory("", {
            "acme/api": "bogus: true\nlimits:\n  reviewRounds: x\n",
        });
        const path = join(config, "repos", "acme", "api.yaml");

        const error = await workflowErrorFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);
        const web = await workflowOptionsFor([
            "drain",
            "acme/web",
            "--config",
            config,
        ]);

        expect(error.message).toStartWith(
            `Invalid configuration in ${path}:\n`,
        );
        expect(error.message).toContain("  bogus: unknown key");
        expect(web.repo).toBe("acme/web");
    });

    test("an invalid config.yaml fails every repository", async () => {
        const config = await writeConfigDirectory("bogus: true\n");
        const path = join(config, "config.yaml");

        for (const argument of ["acme/api", "acme/web"]) {
            const error = await workflowErrorFor([
                "drain",
                argument,
                "--config",
                config,
            ]);
            expect(error.message).toStartWith(
                `Invalid configuration in ${path}:\n`,
            );
        }
    });

    test("the merged result is validated again", async () => {
        const config = await writeConfigDirectory(
            "labels:\n  ready-for-agent: ready\n",
            { "acme/api": "labels:\n  ready-for-human: Ready\n" },
        );

        const error = await workflowErrorFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);

        expect(error.message).toContain(
            "  labels.ready-for-human: uses the same label as ready-for-agent",
        );
        expect(error.message).toContain(join("repos", "acme", "api.yaml"));
    });
});

describe("key placement", () => {
    test("repository keys are rejected in config.yaml", async () => {
        const { message } = await failureFor(
            "branch: main\nverify: [bun test]\nmerge: human\nconcurrency: 2\n",
        );

        for (const key of ["branch", "verify", "merge", "concurrency"]) {
            expect(message).toContain(
                `  ${key}: belongs in repos/<owner>/<repo>.yaml`,
            );
        }
    });

    test("global keys are rejected in a repository file", async () => {
        const config = await writeConfigDirectory("", {
            "acme/api": "workspace: /tmp/w\nmaxIssuesInFlight: 2\n",
        });

        const error = await workflowErrorFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);

        expect(error.message).toContain("  workspace: belongs in config.yaml");
        expect(error.message).toContain(
            "  maxIssuesInFlight: belongs in config.yaml",
        );
    });

    test("repos and defaultOwner are removed keys", async () => {
        const { message } = await failureFor(
            "defaultOwner: acme\nrepos:\n  acme/api:\n    branch: main\n",
        );

        expect(message).toContain(
            "  repos: removed key; track a repository with repos/<owner>/<repo>.yaml instead",
        );
        expect(message).toContain("  defaultOwner: removed key");
    });
});

describe("relative paths", () => {
    const sources = {
        reader: yamlConfigDocumentReader,
        environment: {},
        homeDirectory: "/home/tester",
        currentDirectory: "/work/cwd",
        githubLogin: async () => "octocat",
    };

    test("resolve against the directory of the file that sets them", async () => {
        const configDirectory = await writeConfigDirectory(
            "workspace: ws\nskills:\n  dir: ./skills\n",
            { "acme/api": "skills:\n  dir: ../local-skills\n" },
        );

        const global = await resolveRalphieConfig(
            { repo: "acme/web", configDirectory },
            sources,
        );
        const local = await resolveRalphieConfig(
            { repo: "acme/api", configDirectory },
            sources,
        );

        expect(global.settings.workspace).toBe(join(configDirectory, "ws"));
        expect(global.settings.skills.dir).toBe(
            join(configDirectory, "skills"),
        );
        expect(local.settings.skills.dir).toBe(
            join(configDirectory, "repos", "local-skills"),
        );
    });

    test("expand ~, and --set paths resolve against the current directory", async () => {
        const configDirectory = await writeConfigDirectory(
            "workspace: ~/spaces\n",
        );

        const file = await resolveRalphieConfig(
            { repo: "acme/api", configDirectory },
            sources,
        );
        const set = await resolveRalphieConfig(
            {
                repo: "acme/api",
                configDirectory,
                overrides: ["workspace=other", "skills.dir=./s"],
            },
            sources,
        );

        expect(file.settings.workspace).toBe("/home/tester/spaces");
        expect(set.settings.workspace).toBe("/work/cwd/other");
        expect(set.settings.skills.dir).toBe("/work/cwd/s");
    });
});

const failureFor = async (
    yaml: string,
    extraArgs: ReadonlyArray<string> = [],
): Promise<{ readonly config: string; readonly message: string }> => {
    const directory = await writeConfigDirectory(yaml);
    const error = await workflowErrorFor([
        "drain",
        "acme/api",
        "--config",
        directory,
        ...extraArgs,
    ]);
    return { config: join(directory, "config.yaml"), message: error.message };
};

describe("validation", () => {
    test("rejects credential-looking keys instead of storing them", async () => {
        const { message } = await failureFor(`
token: ghp_secret
harnesses:
  claude:
    apiKey: sk-secret
`);

        expect(message).toContain("  token: unknown key");
        expect(message).toContain("  harnesses.claude.apiKey: unknown key");
    });

    test("names the path of unknown keys, wrong types and unknown values", async () => {
        const { config, message } = await failureFor(`
workspac: /tmp/typo
intake:
  sort: newest
limits:
  reviewRounds: "3"
  verificationFixes: 0
`);

        expect(message).toStartWith(`Invalid configuration in ${config}:\n`);
        for (const line of [
            "  workspac: unknown key",
            "  intake.sort: Invalid option",
            "  limits.reviewRounds: Invalid input: expected number, received string",
            "  limits.verificationFixes: Too small",
        ]) {
            expect(message).toContain(line);
        }
    });

    test("rejects unknown harness and role names at the exact path", async () => {
        const { message } = await failureFor(`
harnesses:
  cursor:
    model: x
roles:
  default: gemini
  reviewr: claude
  implementer:
    harness: claude
    effort: 3
`);

        for (const line of [
            "  harnesses.cursor: unknown key",
            "  roles.default: Invalid input",
            "  roles.reviewr: unknown key",
            "  roles.implementer: Invalid input",
        ]) {
            expect(message).toContain(line);
        }
    });

    test("assigns the configured hand-off verifier harness, model and effort", async () => {
        const config = await writeConfigDirectory(`
roles:
  hand-off-verifier:
    harness: codex
    model: gpt-5
    effort: high
`);
        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
        ]);
        expect(options.roles["hand-off-verifier"]).toEqual({
            harness: "codex",
            approval: "safe",
            model: "gpt-5",
            effort: "high",
        });
    });

    test("rejects the removed preflight role with its replacement", async () => {
        const { message } = await failureFor("roles:\n  preflight: claude\n");
        expect(message).toContain(
            "roles.preflight: removed key; use roles.hand-off-verifier instead",
        );
    });

    test("rejects the removed decomposer role", async () => {
        const { message } = await failureFor("roles:\n  decomposer: claude\n");
        expect(message).toContain("roles.decomposer: removed key");
    });

    test("rejects the removed decomposition depth limit", async () => {
        const { message } = await failureFor(
            "limits:\n  maxDecompositionDepth: 3\n",
        );
        expect(message).toContain("limits.maxDecompositionDepth: removed key");
    });

    test("layers roles and harnesses per repository and per run", async () => {
        const config = await writeConfigDirectory(
            "harnesses:\n  claude:\n    model: opus\nroles:\n  default: claude\n",
            { "acme/api": "roles:\n  reviewer: codex\n" },
        );

        const options = await workflowOptionsFor([
            "drain",
            "acme/api",
            "--config",
            config,
            "--set",
            "harnesses.claude.effort=low",
        ]);

        expect(options.roles.implementer).toEqual({
            harness: "claude",
            approval: "safe",
            model: "opus",
            effort: "low",
        });
        expect(options.roles["standards-reviewer"].harness).toBe("codex");
        expect(options.roles["spec-reviewer"].harness).toBe("codex");
    });

    test("rejects two triage roles mapped to the same label", async () => {
        const { message } = await failureFor(
            "labels:\n  ready-for-agent: ready\n  ready-for-human: Ready\n",
        );

        expect(message).toContain(
            "  labels.ready-for-human: uses the same label as ready-for-agent",
        );
    });

    test("marks problems introduced by --set", async () => {
        const { message } = await failureFor("{}", [
            "--set",
            "limits.reviewRound=3",
            "--set",
            "branch=[main]",
        ]);

        expect(message).toContain(
            "  limits.reviewRound: unknown key (from --set)",
        );
        expect(message).toContain(
            "  branch: Invalid input: expected string, received array (from --set)",
        );
    });

    test("rejects malformed --set arguments", async () => {
        for (const [argument, reason] of [
            ["limits.reviewRounds", "expected path=value"],
            ["limits..reviewRounds=3", 'cannot read a key at ".reviewRounds"'],
            ['repos."acme/api"x=3', 'expected "." after acme/api'],
            ["workspace.path=/tmp", "workspace is not a mapping"],
        ] as const) {
            const { message } = await failureFor("workspace: /tmp/w\n", [
                "--set",
                argument,
            ]);
            expect(message).toBe(`Invalid --set ${argument}: ${reason}.`);
        }
    });

    test("rejects a file that is not a mapping or not YAML", async () => {
        const list = await failureFor("- one\n- two\n");
        expect(list.message).toBe(
            `Invalid configuration in ${list.config}: the file must be a mapping of settings.`,
        );

        const broken = await failureFor("limits: [1,\n  b: {");
        expect(broken.message).toStartWith(
            `Configuration file ${broken.config} is not valid YAML:`,
        );
    });
});

describe("configuration location", () => {
    const trackApi = async (directory: string): Promise<void> => {
        await mkdir(join(directory, "repos", "acme"), { recursive: true });
        await writeFile(join(directory, "repos", "acme", "api.yaml"), "");
    };

    test("reads $XDG_CONFIG_HOME/ralphie by default", async () => {
        const xdg = await temporaryDirectory();
        const directory = join(xdg, "ralphie");
        await mkdir(directory, { recursive: true });
        await writeFile(
            join(directory, "config.yaml"),
            "workspace: /tmp/from-xdg\n",
        );
        await trackApi(directory);

        const options = await workflowOptionsFor(["drain", "acme/api"], {
            environment: { XDG_CONFIG_HOME: xdg },
        });

        expect(options.workspace).toBe("/tmp/from-xdg");
    });

    test("falls back to ~/.config/ralphie", async () => {
        const home = await temporaryDirectory();
        const directory = join(home, ".config", "ralphie");
        await mkdir(directory, { recursive: true });
        await writeFile(
            join(directory, "config.yaml"),
            "workspace: /tmp/from-home\n",
        );
        await trackApi(directory);

        const options = await workflowOptionsFor(["drain", "acme/api"], {
            environment: {},
            homeDirectory: home,
        });

        expect(options.workspace).toBe("/tmp/from-home");
    });

    test("fails clearly when there is no config file", async () => {
        const home = await temporaryDirectory();

        const error = await workflowErrorFor(["drain", "acme/api"], {
            homeDirectory: home,
        });

        expect(error.message).toBe(
            `No configuration file found at ${join(home, ".config", "ralphie", "config.yaml")}. ` +
                "Run ralphie init to create one (see docs/configuration.md), or pass --config <dir>.",
        );
    });

    test("fails when the --config directory has no config.yaml", async () => {
        const missing = await temporaryDirectory();

        const error = await workflowErrorFor([
            "drain",
            "acme/api",
            "--config",
            missing,
        ]);

        expect(error.message).toBe(
            `Configuration file not found: ${join(missing, "config.yaml")}.`,
        );
    });
});