import { expect, test } from "bun:test";
import { makeProblemReportTracker } from "../../src/github/adapters/problem-reports.ts";
import type { ProblemReport } from "../../src/reports/ports.ts";
import { collectDiagnostics } from "../../src/reports/app/diagnostics.ts";
import type { CommandRunnerService } from "../../src/process/ports.ts";

const make = (push: boolean, parent = "beremaran/ralphie") => {
    const calls: string[][] = [];
    const runner: CommandRunnerService = {
        run: async (_cmd, args) => {
            calls.push([...args]);
            const request = args.join(" ");
            let value: unknown = {};
            if (request === "api --method GET repos/beremaran/ralphie")
                value = {
                    permissions: { push },
                    clone_url: "https://github.com/beremaran/ralphie.git",
                    default_branch: "main",
                };
            if (request === "api --method GET repos/person/ralphie")
                value = {
                    clone_url: "https://github.com/person/ralphie.git",
                    parent: { full_name: parent },
                };
            return {
                exitCode: 0,
                stderr: "",
                stdout:
                    request === "api --method GET user --jq .login"
                        ? "person"
                        : JSON.stringify(value),
            };
        },
    };
    return { tracker: makeProblemReportTracker(runner), calls };
};
test("a user without source or upstream access gets a verified fork automatically", async () => {
    const { tracker, calls } = make(false);
    expect(await tracker.destination()).toEqual({
        owner: "person",
        pushUrl: "https://github.com/person/ralphie.git",
        base: "main",
    });
    expect(calls).toContainEqual([
        "repo",
        "fork",
        "beremaran/ralphie",
        "--clone=false",
        "--remote=false",
    ]);
});
test("upstream contributors can publish a branch directly without creating a fork", async () => {
    const { tracker, calls } = make(true);
    expect(await tracker.destination()).toEqual({
        owner: "beremaran",
        pushUrl: "https://github.com/beremaran/ralphie.git",
        base: "main",
    });
    expect(calls).toHaveLength(1);
});
test("a repository with the same name is not mistaken for Ralphie's fork", async () => {
    await expect(
        make(false, "someone/other").tracker.destination(),
    ).rejects.toThrow("not a fork");
});
test("existing repair PRs are found with a branch-only filter and verified owner", async () => {
    const calls: string[][] = [];
    const tracker = makeProblemReportTracker({
        run: async (_command, args) => {
            calls.push([...args]);
            const heads = [
                {
                    url: "https://github.com/beremaran/ralphie/pull/1",
                    headRepositoryOwner: { login: "unrelated" },
                },
                {
                    url: "https://github.com/beremaran/ralphie/pull/2",
                    headRepositoryOwner: { login: "Person" },
                },
            ];
            return {
                exitCode: 0,
                stderr: "",
                stdout:
                    args[1] === "list" &&
                    args[args.indexOf("--head") + 1] === "ralphie/report-one"
                        ? JSON.stringify(heads)
                        : "[]",
            };
        },
    });
    const report = {
        id: "one",
        issueNumber: 42,
    } as import("../../src/reports/ports.ts").ProblemReport;
    const url = await tracker.pullRequest({
        report,
        owner: "person",
        branch: "ralphie/report-one",
        base: "main",
        summary: "Fix parser",
    });
    expect(url).toBe("https://github.com/beremaran/ralphie/pull/2");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.at(-1)).toBe("url,headRepositoryOwner");
});
test("large run summaries produce a shareable GitHub issue without disabling evidence", async () => {
    let body = "";
    const tracker = makeProblemReportTracker({
        run: async (_command, args, options) => {
            if (args[1] === "create") {
                body = options?.stdin ?? "";
                return {
                    exitCode: 0,
                    stderr: "",
                    stdout: "https://github.com/beremaran/ralphie/issues/42",
                };
            }
            return { exitCode: 0, stderr: "", stdout: "[]" };
        },
    });
    const bundle = collectDiagnostics({
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "run-1",
        includeTranscripts: false,
        summary: {
            progress: {
                outcomes: Array.from({ length: 2000 }, (_, index) => ({
                    issueNumber: index + 1,
                    kind: "completed",
                })),
            },
        },
        text: JSON.stringify({
            stage: "implementation",
            status: "failed",
            message: "Latest failure",
        }),
    });
    const result = await tracker.issue({
        id: "large-run",
        status: "draft",
        stage: "Preview",
        createdAt: "now",
        updatedAt: "now",
        description: "x".repeat(4000),
        bundle,
    });
    expect(result.number).toBe(42);
    expect(body.length).toBeLessThan(60000);
    expect(body).toContain("Latest failure");
});
test("a matching branch in a different fork does not prevent creating this repair's PR", async () => {
    const calls: string[][] = [];
    const tracker = makeProblemReportTracker({
        run: async (_command, args) => {
            calls.push([...args]);
            return {
                exitCode: 0,
                stderr: "",
                stdout:
                    args[1] === "list"
                        ? JSON.stringify([
                              {
                                  url: "https://github.com/beremaran/ralphie/pull/1",
                                  headRepositoryOwner: {
                                      login: "someone-else",
                                  },
                              },
                              {
                                  url: "https://github.com/beremaran/ralphie/pull/2",
                                  headRepositoryOwner: null,
                              },
                          ])
                        : "https://github.com/beremaran/ralphie/pull/3",
            };
        },
    });
    const report: ProblemReport = {
        id: "one",
        issueNumber: 42,
        createdAt: "now",
        updatedAt: "now",
        status: "running",
        stage: "Publishing repair",
        description: "Fix parsing",
        bundle: collectDiagnostics({
            version: "1",
            commit: "sha",
            repository: "owner/repo",
            runId: "run-1",
            includeTranscripts: false,
            summary: {},
            text: "",
        }),
    };
    expect(
        await tracker.pullRequest({
            report,
            owner: "person",
            branch: "ralphie/report-one",
            base: "main",
            summary: "Fixed parsing",
        }),
    ).toBe("https://github.com/beremaran/ralphie/pull/3");
    expect(calls[1]?.slice(0, 6)).toEqual([
        "pr",
        "create",
        "--repo",
        "beremaran/ralphie",
        "--head",
        "person:ralphie/report-one",
    ]);
});