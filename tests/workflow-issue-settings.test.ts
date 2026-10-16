import { describe, expect, test } from "bun:test";

import type { SessionRequest } from "../src/harness/ports.ts";
import {
    assignmentChanged,
    changedSettingKeys,
    refreshedRequest,
    settingsFromOptions,
} from "../src/workflow/app/issue-settings.ts";
import type { IssueSettings } from "../src/workflow/ports.ts";
import { defaultRoles } from "./shared/agent-sessions.ts";

const request: SessionRequest = {
    role: "implementer",
    issue: 42,
    harness: "claude",
    prompt: "Implement the issue.",
    directory: "/repo",
    access: "safe",
    timeoutMs: 60_000,
    model: "model-a",
    maxBudgetUsd: 1,
    skillsDirectory: "/old-skills",
};

const settings = (overrides: Partial<IssueSettings> = {}): IssueSettings => ({
    roles: defaultRoles(),
    ...overrides,
});

describe("changedSettingKeys", () => {
    test("names the dotted keys that differ and nothing else", () => {
        const before = {
            roles: { implementer: { model: "a", harness: "x" } },
            merge: "auto",
        };
        const after = {
            roles: { implementer: { model: "b", harness: "x" } },
            merge: "auto",
        };
        expect(changedSettingKeys(before, after)).toEqual([
            "roles.implementer.model",
        ]);
    });

    test("reports a key that appears or disappears, and array changes as a whole", () => {
        expect(
            changedSettingKeys({ verify: ["a"] }, { verify: ["a", "b"] }),
        ).toEqual(["verify"]);
        expect(changedSettingKeys({ merge: "auto" }, {})).toEqual(["merge"]);
    });

    test("is empty for equal settings", () => {
        expect(changedSettingKeys({ a: { b: 1 } }, { a: { b: 1 } })).toEqual(
            [],
        );
    });
});

describe("assignmentChanged", () => {
    test("is true when the harness, model or effort differs from the role", () => {
        const assignment = {
            harness: "claude",
            approval: "safe" as const,
            model: "model-a",
        };
        expect(assignmentChanged(request, assignment)).toBe(false);
        expect(
            assignmentChanged(request, { ...assignment, model: "model-b" }),
        ).toBe(true);
        expect(
            assignmentChanged(request, { ...assignment, harness: "codex" }),
        ).toBe(true);
        expect(
            assignmentChanged(request, { ...assignment, effort: "high" }),
        ).toBe(true);
    });
});

describe("refreshedRequest", () => {
    test("rebuilds the harness, model, limits and skills from the current settings", () => {
        const refreshed = refreshedRequest(
            request,
            settings({
                roles: {
                    ...defaultRoles(),
                    implementer: {
                        harness: "codex",
                        approval: "safe",
                        model: "model-b",
                        effort: "high",
                    },
                },
                sessionLimits: {
                    editTimeoutMs: 5_000,
                    readOnlyTimeoutMs: 2_000,
                },
                skillsDirectory: "/new-skills",
            }),
        );
        expect(refreshed).toMatchObject({
            harness: "codex",
            model: "model-b",
            effort: "high",
            timeoutMs: 5_000,
            skillsDirectory: "/new-skills",
            prompt: request.prompt,
            issue: 42,
        });
        expect(refreshed.maxBudgetUsd).toBeUndefined();
    });

    test("follows a changed approval unless the request was narrowed to read-only", () => {
        const roles = defaultRoles();
        const yolo = refreshedRequest(
            request,
            settings({
                roles: {
                    ...roles,
                    implementer: { ...roles.implementer, approval: "yolo" },
                },
            }),
        );
        expect(yolo.access).toBe("yolo");

        const narrowed = refreshedRequest(
            { ...request, access: "read-only" },
            settings({
                roles: {
                    ...roles,
                    implementer: { ...roles.implementer, approval: "yolo" },
                },
            }),
        );
        expect(narrowed.access).toBe("read-only");
    });
});

describe("settingsFromOptions", () => {
    test("takes the issue-scoped values from the run's options", () => {
        const roles = defaultRoles();
        expect(
            settingsFromOptions({
                repo: "owner/repo",
                issueFilters: { labels: [], sort: "created" } as never,
                roles,
                merge: "human",
                verificationCommands: ["bun test"],
                implementationAttempts: 2,
                workspace: "/tmp/ralphie",
                runId: "run",
            }),
        ).toEqual({
            merge: "human",
            roles,
            verificationCommands: ["bun test"],
            implementationAttempts: 2,
        });
    });
});