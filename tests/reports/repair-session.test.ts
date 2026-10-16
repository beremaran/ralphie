import { expect, test } from "bun:test";
import { makeRepairSession } from "../../src/reports/app/repair-session.ts";
import { makeHarnessService } from "../../src/harness/app/harness-service.ts";
import { makeScriptedAdapter } from "../harness/scripted-adapter.ts";
import type { ProblemReport } from "../../src/reports/ports.ts";

const report: ProblemReport = {
    id: "repair-1",
    createdAt: "now",
    updatedAt: "now",
    status: "running",
    stage: "Implementing repair",
    description: "The parser rejects valid input",
    harness: "claude",
    issueNumber: 42,
    bundle: {
        version: "1",
        commit: "sha",
        repository: "owner/repo",
        runId: "run-1",
        includeTranscripts: false,
        summary: {},
        events: [],
        truncated: false,
    },
};
const patch =
    "diff --git a/parser.ts b/parser.ts\n--- a/parser.ts\n+++ b/parser.ts\n@@ -1 +1 @@\n-old parser\n+fixed parser\n";
const make = (approved = true) => {
    const { adapter, requests } = makeScriptedAdapter({
        name: "claude",
        nativeSchema: true,
        turns: [
            {
                outcome: {
                    ok: true,
                    harnessSessionID: "implementation",
                    text: "",
                    structured: { summary: "Fixed parser" },
                },
            },
            {
                outcome: {
                    ok: true,
                    harnessSessionID: "review",
                    text: "",
                    structured: { approved, summary: "Review result" },
                },
            },
        ],
    });
    const harness = makeHarnessService({
        adapters: { claude: adapter },
        listener: () => {},
        ids: { next: () => "session" },
    });
    let removed = false;
    let published = "";
    const session = makeRepairSession(
        harness,
        () => "safe",
        async () => patch,
        {
            publish: async ({ contents }) => {
                published = contents;
                return {
                    path: "/managed/.ralphie-review/repair.diff",
                    remove: async () => {
                        removed = true;
                    },
                };
            },
        },
    );
    return {
        session,
        requests,
        published: () => published,
        removed: () => removed,
    };
};
test("shell-less repair reviewers receive a readable file containing the complete deterministic patch", async () => {
    const f = make();
    await f.session({
        report,
        directory: "/managed",
        signal: new AbortController().signal,
    });
    expect(f.published()).toBe(patch);
    expect(f.requests).toHaveLength(3);
    for (const request of f.requests.slice(1)) {
        expect(request.access).toBe("read-only");
        expect(request.prompt).toContain(
            "/managed/.ralphie-review/repair.diff",
        );
    }
    expect(f.removed()).toBe(true);
});
test("repair review evidence is cleaned up when a reviewer rejects the patch", async () => {
    const f = make(false);
    await expect(
        f.session({
            report,
            directory: "/managed",
            signal: new AbortController().signal,
        }),
    ).rejects.toThrow("requested changes");
    expect(f.removed()).toBe(true);
});