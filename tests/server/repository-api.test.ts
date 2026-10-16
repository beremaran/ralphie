import { expect, test } from "bun:test";
import {
    makeRepositoryApi,
    type RepositoryApiDependencies,
} from "../../src/server/app/repository-api.ts";
import { makeMemoryConfigDocumentStore } from "../shared/fake-config-document-store.ts";

type ApiBody = {
    text: string;
    valid: boolean;
    diagnostics: unknown[];
    changes: unknown[];
    repository: string;
    repositories: Array<{ repository: string; diagnostics: unknown[] }>;
    issues: Array<{
        number: number;
        status: string;
        blockers: Array<{ number: number }>;
    }>;
};
const json = async (response: Response): Promise<ApiBody> =>
    (await response.json()) as ApiBody;

const make = (
    initial: Readonly<Record<string, string>> = {},
    overrides: Partial<RepositoryApiDependencies> = {},
) => {
    const store = makeMemoryConfigDocumentStore({
        config: "# global comment\n",
        "repos/Owner/Repo": "merge: human\n",
        ...initial,
    });
    const api = makeRepositoryApi({
        store,
        configDirectory: "/config",
        homeDirectory: "/home/test",
        version: "1.0.0",
        repositories: { resolve: async () => "Owner/Repo" },
        issues: {
            listOpen: async () => [],
            refresh: async () => {
                throw new Error("unused");
            },
        },
        relationships: {
            listBlockedBy: async () => [],
            listSubIssues: async () => [],
        },
        ...overrides,
    });
    const call = async (
        path: string,
        method = "GET",
        body?: unknown,
        headers: Record<string, string> = {},
    ) =>
        (await api(
            new Request(`http://localhost:7337/api/${path}`, {
                method,
                headers: { "Content-Type": "application/json", ...headers },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            }),
        ))!;
    return { store, call };
};

test("reads text with an ETag and saves only against that hash", async () => {
    const { call, store } = make();
    const read = await call("config/config");
    expect(await json(read)).toMatchObject({ text: "# global comment\n" });
    const tag = read.headers.get("ETag")!;
    const saved = await call(
        "config/config",
        "PUT",
        { text: "# retain comments\nmaxIssuesInFlight: 4\n" },
        { "If-Match": tag },
    );
    expect(saved.status).toBe(200);
    expect(saved.headers.get("ETag")).not.toBe(tag);
    expect((await store.read("config"))?.text).toContain("# retain comments");
    expect(
        (
            await call(
                "config/config",
                "PUT",
                { text: "maxIssuesInFlight: 2\n" },
                { "If-Match": tag },
            )
        ).status,
    ).toBe(412);
});

test("validation reports a merged label clash and saving it returns the same diagnostics without a write", async () => {
    const { call, store } = make({
        "repos/Owner/Repo": "labels:\n  needs-info: shared\n",
    });
    const loaded = await call("config/config");
    const proposed = { text: "labels:\n  ready-for-agent: shared\n" };
    const validation = await call("config/config/validate", "POST", proposed);
    const result = await json(validation);
    expect(result.valid).toBe(false);
    expect(JSON.stringify(result.diagnostics)).toContain("uses the same label");
    const saved = await call("config/config", "PUT", proposed, {
        "If-Match": loaded.headers.get("ETag")!,
    });
    expect(saved.status).toBe(422);
    expect((await json(saved))!.diagnostics).toEqual(result.diagnostics);
    expect((await store.read("config"))?.text).toBe("# global comment\n");
});

test("validation reports each changed key's application scope", async () => {
    const { call } = make();
    const response = await call("config/config/validate", "POST", {
        text: "workspace: /work\nroles:\n  default: codex\nhistory:\n  keep: 5\n",
    });
    expect((await json(response)).changes).toEqual([
        { path: "workspace", scope: "next-run" },
        { path: "roles.default", scope: "next-issue" },
        { path: "history.keep", scope: "now" },
    ]);
});

test("tracking resolves canonical casing and creates only the modeline; untracking keeps other documents", async () => {
    const { call, store } = make();
    await store.remove("repos/Owner/Repo");
    const tracked = await call("repositories", "POST", {
        repository: "owner/repo",
    });
    expect(tracked.status).toBe(201);
    expect((await json(tracked)).repository).toBe("Owner/Repo");
    expect((await store.read("repos/Owner/Repo"))?.text).toBe(
        "# yaml-language-server: $schema=https://raw.githubusercontent.com/beremaran/ralphie/v1.0.0/schema/repository.schema.json\n",
    );
    expect(
        (await call("repositories", "POST", { repository: "OWNER/REPO" }))
            .status,
    ).toBe(409);
    expect((await call("repositories/owner/repo", "DELETE")).status).toBe(204);
    expect(await store.read("repos/Owner/Repo")).toBeUndefined();
    expect((await store.read("config"))?.text).toBe("# global comment\n");
});

test("repository listing includes invalid entries without hiding healthy ones", async () => {
    const { call } = make({ "repos/Other/Repo": "merge: wrong\n" });
    const response = await call("repositories");
    const { repositories } = await json(response);
    expect(
        repositories.find(
            (item: { repository: string; diagnostics: unknown[] }) =>
                item.repository === "Owner/Repo",
        )!.diagnostics,
    ).toEqual([]);
    expect(
        repositories.find(
            (item: { repository: string; diagnostics: unknown[] }) =>
                item.repository === "Other/Repo",
        )!.diagnostics.length,
    ).toBeGreaterThan(0);
});

test("queue preview uses intake order and reports open tracking blocker leaves without mutations", async () => {
    const requests: unknown[] = [];
    const issue = (number: number) => ({
        number,
        title: `Issue ${number}`,
        url: `https://github.com/Owner/Repo/issues/${number}`,
        body: null,
        labels: ["ready-for-agent", "web-ui"],
        state: "open" as const,
    });
    const { call } = make(
        {
            "repos/Owner/Repo":
                "intake:\n  requireLabels: [web-ui]\n  sort: updated:desc\n",
        },
        {
            issues: {
                listOpen: async (repository, filters) => {
                    requests.push({ repository, filters });
                    return [
                        issue(8),
                        issue(7),
                        { ...issue(10), subIssueCount: 2 },
                    ];
                },
                refresh: async () => {
                    throw new Error("preview must not refresh or mutate");
                },
            },
            relationships: {
                listBlockedBy: async (_repo, number) =>
                    number === 7 ? [{ ...issue(20), subIssueCount: 1 }] : [],
                listSubIssues: async () => [
                    issue(9),
                    { ...issue(11), state: "closed" },
                ],
            },
        },
    );
    const response = await call("repositories/Owner/Repo/queue");
    expect(response.status).toBe(200);
    const { issues } = await json(response);
    expect(
        issues.map((entry: { number: number; status: string }) => [
            entry.number,
            entry.status,
        ]),
    ).toEqual([
        [8, "eligible"],
        [7, "blocked"],
    ]);
    expect(
        issues[1]!.blockers.map((entry: { number: number }) => entry.number),
    ).toEqual([9]);
    expect(requests).toEqual([
        {
            repository: "Owner/Repo",
            filters: {
                labels: ["ready-for-agent", "web-ui"],
                sort: "updated",
                order: "desc",
            },
        },
    ]);
});
test("limits report the repository's resolved concurrency and the global cap without GitHub calls", async () => {
    const { call } = make(
        {
            config: "maxIssuesInFlight: 2\n",
            "repos/Owner/Repo": "concurrency: 3\n",
        },
        {
            issues: {
                listOpen: async () => {
                    throw new Error("limits must not read GitHub");
                },
                refresh: async () => {
                    throw new Error("unused");
                },
            },
        },
    );
    const response = await call("repositories/Owner/Repo/limits");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
        concurrency: 3,
        maxIssuesInFlight: 2,
    });
});

test("limits report invalid configuration as 422", async () => {
    const { call } = make({ "repos/Owner/Repo": "concurrency: zero\n" });
    const response = await call("repositories/Owner/Repo/limits");
    expect(response.status).toBe(422);
});

test("logical repository names can end in validate without being confused with the validation route", async () => {
    const { call } = make({ "repos/Owner/validate": "merge: human\n" });
    const response = await call("config/repos/Owner/validate");
    expect(response.status).toBe(200);
    expect((await json(response)).text).toBe("merge: human\n");
});

test("saving rewrites only Ralphie's old modeline and keeps authored comments", async () => {
    const { call, store } = make();
    const loaded = await call("config/repos/Owner/Repo");
    const text =
        "# yaml-language-server: $schema=https://raw.githubusercontent.com/beremaran/ralphie/v0.1.0/schema/repository.schema.json\n# keep this note\nmerge: human\n";
    const response = await call(
        "config/repos/Owner/Repo",
        "PUT",
        { text },
        { "If-Match": loaded.headers.get("ETag")! },
    );
    expect(response.status).toBe(200);
    expect((await store.read("repos/Owner/Repo"))?.text).toBe(
        text.replace("v0.1.0", "v1.0.0"),
    );
});
test("case collisions are reported on both files and an exact untrack can repair one", async () => {
    const { call, store } = make({ "repos/owner/repo": "merge: auto\n" });
    const listed = await json(await call("repositories"));
    expect(
        listed.repositories.every((entry) => entry.diagnostics.length > 0),
    ).toBe(true);
    expect((await call("repositories/owner/repo", "DELETE")).status).toBe(204);
    expect(await store.read("repos/owner/repo")).toBeUndefined();
    expect(await store.read("repos/Owner/Repo")).toBeDefined();
});
test("validation names an unverified harness that a role uses until it opts in", async () => {
    const { call } = make();
    const unopted = await json(
        await call("config/config/validate", "POST", {
            text: "roles:\n  default: opencode\n",
        }),
    );
    expect(unopted.valid).toBe(false);
    expect(JSON.stringify(unopted.diagnostics)).toContain(
        "harnesses.opencode.experimental: Harness opencode has not been verified",
    );
    const opted = await json(
        await call("config/config/validate", "POST", {
            text: "roles:\n  default: opencode\nharnesses:\n  opencode:\n    experimental: true\n",
        }),
    );
    expect(opted.valid).toBe(true);
});
test("untracking is refused with 409 while the repository has an unfinished run", async () => {
    const { call, store } = make({}, { hasUnfinishedRun: async () => true });
    const refused = await call("repositories/owner/repo", "DELETE");
    expect(refused.status).toBe(409);
    expect(await json(refused)).toMatchObject({
        error: { code: "run_unfinished" },
    });
    expect(await store.read("repos/Owner/Repo")).toBeDefined();
});