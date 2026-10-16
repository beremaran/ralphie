import { expect, test } from "bun:test";
import { makeProblemReportTracker } from "../../src/github/adapters/problem-reports.ts";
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