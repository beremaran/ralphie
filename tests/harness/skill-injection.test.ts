import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nodeSkillFileSystem } from "../../src/harness/adapters/skill-file-system.ts";
import { makeHarnessService } from "../../src/harness/app/harness-service.ts";
import {
    makeSessionPreparation,
    skillInvocation,
    skillLocation,
} from "../../src/harness/app/skill-injection.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";
import { HARNESS_NAMES } from "../../src/harness/ports.ts";
import { makeScriptedAdapter } from "./scripted-adapter.ts";

const LABELS = {
    "needs-triage": "triage-me",
    "needs-info": "needs-info",
    "ready-for-agent": "agent-ok",
    "ready-for-human": "ready-for-human",
    wontfix: "wontfix",
};

const exists = async (path: string): Promise<boolean> =>
    await stat(path).then(
        () => true,
        () => false,
    );

const expectReadOnlyTrackerGuide = (guide: string | undefined): void => {
    expect(guide).toContain(
        "You may use the `gh` CLI to read issues, pull requests, comments and CI results.",
    );
    expect(guide).toContain(
        "Do not create, edit, comment on, label, close or reopen",
    );
    expect(guide).toContain(
        "Ralphie performs every change to the tracker itself.",
    );
    expect(guide).not.toMatch(
        /\bgh\s+(?:issue\s+(?:create|comment|edit|close|reopen)|pr\s+(?:create|comment|edit|close|reopen|review))\b/i,
    );

    expect(guide).not.toMatch(/\b(?:POST|PATCH|PUT|DELETE)\b/i);
    const apiLines = Array.from(
        (guide ?? "").matchAll(/`(gh api[^`]*)`/g),
        (match) => match[1] ?? "",
    );
    expect(apiLines.every((line) => /\bgh api --method GET\b/.test(line))).toBe(
        true,
    );
};

const expectTrackerReadCommands = (guide: string | undefined): void => {
    expect(guide).toContain("never use the API to write tracker data.");
    expect(guide).toContain("gh api --method GET");

    for (const command of [
        "gh issue view",
        "gh issue list",
        "gh pr view",
        "gh pr diff",
        "gh pr list",
        "gh run list",
        "gh run view",
    ]) {
        expect(guide).toContain(command);
    }
};

let root: string;
let skills: string;
let checkout: string;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ralphie-skills-"));
    skills = join(root, "skills");
    checkout = join(root, "repo");
    await mkdir(join(skills, "tdd"), { recursive: true });
    await writeFile(join(skills, "tdd", "SKILL.md"), "ralphie tdd");
    await mkdir(join(skills, "triage"), { recursive: true });
    await writeFile(join(skills, "triage", "SKILL.md"), "ralphie triage");
    await writeFile(join(skills, "LICENSE"), "not a skill");
    await mkdir(join(checkout, ".git"), { recursive: true });
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

/** Run one session and report what the harness could see while it ran. */
const sessionView = async (harness: string, during?: () => Promise<void>) => {
    const location = skillLocation(harness) ?? "";
    const seen: Record<string, string | undefined> = {};
    const scripted = makeScriptedAdapter({
        name: harness,
        nativeSchema: true,
        turns: [{ outcome: { ok: true, harnessSessionID: "s", text: "ok" } }],
    });
    const adapter = {
        ...scripted.adapter,
        runTurn: async (
            turn: Parameters<typeof scripted.adapter.runTurn>[0],
        ) => {
            for (const name of ["tdd", "triage"]) {
                seen[name] = await readFile(
                    join(checkout, location, name, "SKILL.md"),
                    "utf8",
                ).catch(() => undefined);
            }
            seen["tracker"] = await readFile(
                join(checkout, "docs/agents/issue-tracker.md"),
                "utf8",
            ).catch(() => undefined);
            seen["labels"] = await readFile(
                join(checkout, "docs/agents/triage-labels.md"),
                "utf8",
            ).catch(() => undefined);
            await during?.();
            return await scripted.adapter.runTurn(turn);
        },
    };
    const service = makeHarnessService({
        adapters: { [harness]: adapter },
        listener: () => {},
        ids: { next: () => "id" },
        preparation: makeSessionPreparation({
            fileSystem: nodeSkillFileSystem,
            skillsDirectory: skills,
            labels: LABELS,
        }),
    });
    const outcome = await service.run({
        role: "implementer",
        issue: 1,
        harness,
        prompt: "go",
        directory: checkout,
        access: "safe",
        timeoutMs: 1000,
    });
    return { outcome, seen, location };
};

test("sessions inject skills in a linked worktree without staging their files", async () => {
    const repository = join(root, "main");
    await CommandRunnerLive.run("git", ["init", "-q", repository]);
    await CommandRunnerLive.run("git", [
        "-C",
        repository,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-qm",
        "initial",
    ]);
    await rm(checkout, { recursive: true, force: true });
    await CommandRunnerLive.run("git", [
        "-C",
        repository,
        "worktree",
        "add",
        "-qb",
        "session",
        checkout,
    ]);
    const { outcome, seen } = await sessionView("opencode", async () => {
        const status = await CommandRunnerLive.run("git", [
            "-C",
            checkout,
            "status",
            "--porcelain",
            "--untracked-files=all",
        ]);
        expect(status.stdout).toBe("");
    });
    expect(outcome.ok).toBe(true);
    expect(seen["tdd"]).toBe("ralphie tdd");
    expect(await exists(join(checkout, ".opencode/skills/tdd"))).toBe(false);
});

describe("skill injection per harness", () => {
    for (const harness of HARNESS_NAMES) {
        test(`${harness} sees the skills during the session only`, async () => {
            const { outcome, seen, location } = await sessionView(harness);
            expect(outcome.ok).toBe(true);
            expect(seen["tdd"]).toBe("ralphie tdd");
            expect(seen["triage"]).toBe("ralphie triage");
            expect(await exists(join(checkout, location, "tdd"))).toBe(false);
            expect(await exists(join(checkout, location, "LICENSE"))).toBe(
                false,
            );
        });

        test(`${harness} gets excludes for everything injected`, async () => {
            const { location } = await sessionView(harness);
            const exclude = await readFile(
                join(checkout, ".git/info/exclude"),
                "utf8",
            );
            expect(exclude).toContain(`/${location}/`);
            expect(exclude).toContain("/docs/agents/issue-tracker.md");
            expect(exclude).toContain("/docs/agents/triage-labels.md");
        });
    }
});

describe("shadowing", () => {
    test("Ralphie's copy wins and the repository skill comes back", async () => {
        const repoSkill = join(checkout, ".claude/skills/tdd");
        await mkdir(repoSkill, { recursive: true });
        await writeFile(join(repoSkill, "SKILL.md"), "repo tdd");
        const other = join(checkout, ".claude/skills/own");
        await mkdir(other, { recursive: true });
        await writeFile(join(other, "SKILL.md"), "repo own");

        const { seen } = await sessionView("claude");

        expect(seen["tdd"]).toBe("ralphie tdd");
        expect(await readFile(join(repoSkill, "SKILL.md"), "utf8")).toBe(
            "repo tdd",
        );
        expect(await readFile(join(other, "SKILL.md"), "utf8")).toBe(
            "repo own",
        );
        expect(await exists(join(skills, "tdd", "SKILL.md"))).toBe(true);
    });

    test("an interrupted session's displaced skill is recovered", async () => {
        const shadowed = join(checkout, ".claude/.ralphie-shadowed/tdd");
        await mkdir(shadowed, { recursive: true });
        await writeFile(join(shadowed, "SKILL.md"), "repo tdd");
        await mkdir(join(checkout, ".claude/skills/tdd"), { recursive: true });
        await writeFile(
            join(checkout, ".claude/skills/tdd/SKILL.md"),
            "stale ralphie",
        );

        await sessionView("claude");

        expect(
            await readFile(
                join(checkout, ".claude/skills/tdd/SKILL.md"),
                "utf8",
            ),
        ).toBe("repo tdd");
    });
});

describe("generated docs", () => {
    test("render labels and tell sessions to use gh for read-only tracker access", async () => {
        const { seen } = await sessionView("claude");
        expect(seen["labels"]).toContain("| `ready-for-agent` | `agent-ok` |");
        expect(seen["tracker"]).toContain(
            "Ralphie supplies the issue content in the prompt.",
        );
        expectReadOnlyTrackerGuide(seen["tracker"]);
        expect(seen["tracker"]).not.toContain("Do not use the `gh` CLI");
        expect(seen["tracker"]).not.toContain("do not call the GitHub API");
    });

    test("committed issue-tracker guidance keeps injected access read-only", async () => {
        const docs = join(checkout, "docs/agents");
        await mkdir(docs, { recursive: true });
        const committedTracker = await readFile(
            join(import.meta.dir, "../../docs/agents/issue-tracker.md"),
            "utf8",
        );
        await writeFile(join(docs, "issue-tracker.md"), committedTracker);

        const { seen } = await sessionView("claude");

        expect(seen["tracker"]).toBe(committedTracker);
        expectReadOnlyTrackerGuide(seen["tracker"]);
        expectTrackerReadCommands(seen["tracker"]);
        expect(seen["labels"]).toContain("agent-ok");
        expect(await readFile(join(docs, "issue-tracker.md"), "utf8")).toBe(
            committedTracker,
        );
        expect(await exists(join(docs, "triage-labels.md"))).toBe(false);
        const exclude = await readFile(
            join(checkout, ".git/info/exclude"),
            "utf8",
        );
        expect(exclude).not.toContain("issue-tracker.md");
    });
});

describe("skill locations", () => {
    test("each harness discovers skills in its own project directory", () => {
        expect(
            Object.fromEntries(
                HARNESS_NAMES.map((name) => [name, skillLocation(name)]),
            ),
        ).toEqual({
            claude: ".claude/skills",
            codex: ".agents/skills",
            pi: ".pi/skills",
            opencode: ".opencode/skills",
        });
    });
});

describe("git hygiene", () => {
    const git = async (...args: string[]): Promise<string> => {
        const child = Bun.spawn(["git", ...args], {
            cwd: checkout,
            stdout: "pipe",
            stderr: "pipe",
        });
        const [out] = await Promise.all([
            new Response(child.stdout).text(),
            child.exited,
        ]);
        return out.trim();
    };

    for (const harness of HARNESS_NAMES) {
        test(`${harness}: git add -A stages nothing Ralphie injected`, async () => {
            await rm(join(checkout, ".git"), { recursive: true });
            await git("init", "-q");
            await writeFile(join(checkout, "real.txt"), "work");
            let staged = "unset";
            await sessionView(harness, async () => {
                await git("add", "-A");
                staged = await git("diff", "--cached", "--name-only");
            });
            expect(staged).toBe("real.txt");
        });
    }
});

describe("skillInvocation", () => {
    test("renders each harness's user-only skill syntax", () => {
        expect(skillInvocation("claude", "tdd")).toBe("/tdd");
        expect(skillInvocation("codex", "tdd")).toBe("$tdd");
        expect(skillInvocation("pi", "tdd")).toBe("/skill:tdd");
        expect(skillInvocation("opencode", "tdd")).toContain("tdd");
    });
});
describe("skill source per request", () => {
    test("a request's skillsDirectory replaces the one the preparation was built with", async () => {
        const issueSkills = join(root, "issue-skills");
        await mkdir(join(issueSkills, "issue-only"), { recursive: true });
        await writeFile(
            join(issueSkills, "issue-only", "SKILL.md"),
            "issue skill",
        );
        const seen: Record<string, string | undefined> = {};
        const scripted = makeScriptedAdapter({
            name: "claude",
            nativeSchema: true,
            turns: [
                { outcome: { ok: true, harnessSessionID: "s", text: "ok" } },
            ],
        });
        const adapter = {
            ...scripted.adapter,
            runTurn: async (
                turn: Parameters<typeof scripted.adapter.runTurn>[0],
            ) => {
                seen.issueOnly = await readFile(
                    join(checkout, ".claude/skills/issue-only/SKILL.md"),
                    "utf8",
                ).catch(() => undefined);
                seen.tdd = await readFile(
                    join(checkout, ".claude/skills/tdd/SKILL.md"),
                    "utf8",
                ).catch(() => undefined);
                return await scripted.adapter.runTurn(turn);
            },
        };
        const service = makeHarnessService({
            adapters: { claude: adapter },
            listener: () => {},
            ids: { next: () => "id" },
            preparation: makeSessionPreparation({
                fileSystem: nodeSkillFileSystem,
                skillsDirectory: skills,
                labels: LABELS,
            }),
        });
        const outcome = await service.run({
            role: "implementer",
            issue: 1,
            harness: "claude",
            prompt: "go",
            directory: checkout,
            access: "safe",
            timeoutMs: 1000,
            skillsDirectory: issueSkills,
        });
        expect(outcome.ok).toBe(true);
        expect(seen.issueOnly).toBe("issue skill");
        expect(seen.tdd).toBeUndefined();
    });
});