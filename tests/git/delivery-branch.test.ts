import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeGitDeliveryBranchService } from "../../src/git/adapters/delivery-branch.ts";
import { CommandRunnerLive } from "../../src/process/adapters/command-runner.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
});

const git = async (path: string, ...args: string[]): Promise<string> => {
    const result = await CommandRunnerLive.run("git", ["-C", path, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
};

const commitFile = async (
    path: string,
    name: string,
    message: string,
): Promise<string> => {
    await writeFile(join(path, name), `${name}\n`);
    await git(path, "add", name);
    await git(path, "commit", "-q", "-m", message);
    return await git(path, "rev-parse", "HEAD");
};

/**
 * An origin with `main` at a base commit, and a clone whose
 * `ralphie/issue-42` carries the commits the test writes. The clone's origin
 * refs are what the adapter reads.
 */
const makeDeliveryRemote = async () => {
    const root = await mkdtemp(join(tmpdir(), "ralphie-delivery-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const origin = join(root, "origin.git");
    const seed = join(root, "seed");
    const clone = join(root, "clone");
    await CommandRunnerLive.run("git", ["init", "-q", "--bare", origin]);
    await CommandRunnerLive.run("git", ["init", "-q", "-b", "main", seed]);
    await git(seed, "config", "user.email", "t@test.local");
    await git(seed, "config", "user.name", "T");
    await git(seed, "config", "commit.gpgsign", "false");
    const base = await commitFile(seed, "base.txt", "base commit");
    await git(seed, "remote", "add", "origin", origin);
    await git(seed, "push", "-q", "origin", "main");
    await CommandRunnerLive.run("git", ["clone", "-q", origin, clone]);
    await git(clone, "config", "user.email", "t@test.local");
    await git(clone, "config", "user.name", "T");
    await git(clone, "config", "commit.gpgsign", "false");
    return { root, origin, seed, clone, base };
};

const pushDelivery = async (
    remote: Awaited<ReturnType<typeof makeDeliveryRemote>>,
    commits: ReadonlyArray<{ name: string; message: string }>,
): Promise<string[]> => {
    await git(remote.seed, "checkout", "-q", "-b", "ralphie/issue-42");
    const shas: string[] = [];
    for (const commit of commits) {
        shas.push(await commitFile(remote.seed, commit.name, commit.message));
    }
    await git(remote.seed, "push", "-q", "origin", "ralphie/issue-42");
    return shas;
};

const RUN_MESSAGE = (subject: string) =>
    `${subject}\n\nRalphie-Run: 2026-10-16-run`;

describe("delivery branch inspection against a real remote", () => {
    test("reports the branch head, the merge base and the commits since it", async () => {
        const remote = await makeDeliveryRemote();
        const [first, second] = await pushDelivery(remote, [
            { name: "a.txt", message: RUN_MESSAGE("First candidate") },
            { name: "b.txt", message: RUN_MESSAGE("Second candidate") },
        ]);
        const service = makeGitDeliveryBranchService(CommandRunnerLive);

        const history = await service.inspect(remote.clone, "main", 42);

        expect(history).toBeDefined();
        expect(history?.head).toBe(second!);
        expect(history?.fixedPoint).toBe(remote.base);
        expect(history?.commits.map(({ sha }) => sha)).toEqual([
            first!,
            second!,
        ]);
        expect(history?.commits[0]?.message).toContain("Ralphie-Run:");
        expect(history?.commits[0]?.parents).toBe(1);
    });

    test("is undefined when the remote has no delivery branch", async () => {
        const remote = await makeDeliveryRemote();
        const service = makeGitDeliveryBranchService(CommandRunnerLive);

        expect(await service.inspect(remote.clone, "main", 42)).toBeUndefined();
    });

    test("keeps a hand-written commit in the history so the adoption check can refuse it", async () => {
        const remote = await makeDeliveryRemote();
        await pushDelivery(remote, [
            { name: "a.txt", message: RUN_MESSAGE("Candidate") },
            { name: "h.txt", message: "Hand edit" },
        ]);
        const service = makeGitDeliveryBranchService(CommandRunnerLive);

        const history = await service.inspect(remote.clone, "main", 42);

        expect(history?.commits.map(({ message }) => message)).toEqual([
            RUN_MESSAGE("Candidate"),
            "Hand edit",
        ]);
    });
});