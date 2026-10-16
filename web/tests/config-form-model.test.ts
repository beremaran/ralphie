import { expect, test } from "bun:test";
import { readAt, writeAt } from "../src/settings/document.ts";
import {
    applyField,
    applyRole,
    capNote,
    formGroups,
    inheritors,
    resolveRoles,
    roleDisplay,
    scopeOf,
} from "../src/settings/form-model.ts";

const fieldWithId = (file: "config" | "repository", id: string) =>
    formGroups(file)
        .flatMap((group) => group.fields)
        .find((field) => field.id === id);

test("each key's scope matches ADR-0010 as the server reports it", () => {
    expect(scopeOf(["maxIssuesInFlight"])).toBe("now");
    expect(scopeOf(["concurrency"])).toBe("now");
    expect(scopeOf(["history", "keep"])).toBe("now");
    expect(scopeOf(["roles", "default"])).toBe("next-issue");
    expect(scopeOf(["harnesses", "claude", "model"])).toBe("next-issue");
    expect(scopeOf(["verify"])).toBe("next-issue");
    expect(scopeOf(["merge"])).toBe("next-issue");
    expect(scopeOf(["workspace"])).toBe("next-run");
    expect(scopeOf(["labels", "wontfix"])).toBe("next-run");
    expect(scopeOf(["branch"])).toBe("next-run");
});

test("the global file has no repository-only keys, and a repository file has no global-only keys", () => {
    expect(fieldWithId("config", "concurrency")).toBeUndefined();
    expect(fieldWithId("config", "maxIssuesInFlight")).toBeDefined();
    expect(fieldWithId("repository", "maxIssuesInFlight")).toBeUndefined();
    expect(fieldWithId("repository", "concurrency")).toBeDefined();
    expect(fieldWithId("repository", "verify")).toBeDefined();
});

test("the experimental toggle exists only for unverified harnesses", () => {
    expect(
        fieldWithId("config", "harnesses/opencode/experimental"),
    ).toBeDefined();
    expect(
        fieldWithId("config", "harnesses/claude/experimental"),
    ).toBeUndefined();
});

test("an empty document resolves every role to the built-in harness", () => {
    const roles = resolveRoles({});
    expect(roles.implementer).toEqual({
        harness: "claude",
        source: "built-in",
    });
    expect(roles["standards-reviewer"]?.harness).toBe("claude");
});

test("roles.default applies to every role without its own assignment, and the fixer follows the implementer", () => {
    const roles = resolveRoles({
        roles: { default: "codex" },
        harnesses: { codex: { model: "gpt-5", effort: "high" } },
    });
    expect(roles.triager).toEqual({
        harness: "codex",
        model: "gpt-5",
        effort: "high",
        source: "default",
    });
    expect(roles.fixer).toEqual({
        ...roles.implementer!,
        source: "implementer",
    });
});

test("reviewers prefer roles.reviewer, and an explicit role wins over both", () => {
    const roles = resolveRoles({
        roles: { default: "claude", reviewer: "pi", "spec-reviewer": "codex" },
    });
    expect(roles["standards-reviewer"]).toMatchObject({
        harness: "pi",
        source: "reviewer",
    });
    expect(roles["spec-reviewer"]).toMatchObject({
        harness: "codex",
        source: "role",
    });
    expect(roles.implementer).toMatchObject({
        harness: "claude",
        source: "default",
    });
});

test("inheritors lists the roles that take a shared assignment", () => {
    const roles = resolveRoles({
        roles: { default: "claude", reviewer: "pi" },
    });
    expect(inheritors(roles, "reviewer")).toEqual([
        "standards-reviewer",
        "spec-reviewer",
    ]);
    expect(inheritors(roles, "default")).toContain("implementer");
    expect(inheritors(roles, "default")).not.toContain("spec-reviewer");
});

test("the effective concurrency note appears only when concurrency exceeds the global cap", () => {
    expect(capNote(3, 2)).toContain("2");
    expect(capNote(2, 2)).toBeUndefined();
    expect(capNote(1, 4)).toBeUndefined();
});

test("a role row writes a bare harness, a map with model and effort, and removes an unset role", () => {
    const bare = applyRole("", "implementer", {
        harness: "codex",
        model: "",
        effort: "",
    });
    expect(readAt(bare, ["roles", "implementer"])).toBe("codex");

    const withModel = applyRole(bare, "implementer", {
        harness: "codex",
        model: "gpt-5",
        effort: "high",
    });
    expect(readAt(withModel, ["roles", "implementer"])).toEqual({
        harness: "codex",
        model: "gpt-5",
        effort: "high",
    });

    const unset = applyRole(withModel, "implementer", {
        harness: "",
        model: "",
        effort: "",
    });
    expect(readAt(unset, ["roles", "implementer"])).toBeUndefined();
});

test("a role map keeps its own comments when only its model changes", () => {
    const text =
        "roles:\n  implementer:\n    # pinned for review\n    harness: codex\n    model: gpt-5\n";
    const next = applyRole(text, "implementer", {
        harness: "codex",
        model: "gpt-6",
        effort: "",
    });
    expect(next).toContain("# pinned for review");
    expect(readAt(next, ["roles", "implementer", "model"])).toBe("gpt-6");
});

test("roleDisplay reads a bare harness and a map the same way", () => {
    expect(roleDisplay("roles:\n  fixer: pi\n", "fixer")).toEqual({
        harness: "pi",
        model: "",
        effort: "",
    });
    expect(
        roleDisplay(
            "roles:\n  fixer:\n    harness: codex\n    effort: low\n",
            "fixer",
        ),
    ).toEqual({ harness: "codex", model: "", effort: "low" });
});

test("a number field writes a number, empty clears the key, and a list splits on commas", () => {
    const limit = fieldWithId("config", "maxIssuesInFlight")!;
    expect(readAt(applyField("", limit, "6"), ["maxIssuesInFlight"])).toBe(6);
    expect(applyField("maxIssuesInFlight: 4\n", limit, "")).toBe("");

    const labels = fieldWithId("config", "intake/requireLabels")!;
    expect(
        readAt(applyField("", labels, "web-ui, ready, "), [
            "intake",
            "requireLabels",
        ]),
    ).toEqual(["web-ui", "ready"]);
});

test("an unset experimental toggle removes the key so the file stays clean", () => {
    const toggle = fieldWithId("config", "harnesses/opencode/experimental")!;
    const on = applyField("", toggle, true);
    expect(readAt(on, ["harnesses", "opencode", "experimental"])).toBe(true);
    const off = applyField(on, toggle, false);
    expect(
        readAt(off, ["harnesses", "opencode", "experimental"]),
    ).toBeUndefined();
});

test("applyField keeps writes to other keys intact", () => {
    const base = "workspace: /srv/a\n";
    const toggle = fieldWithId("config", "triage/enabled")!;
    const next = applyField(base, toggle, true);
    expect(next).toBe(writeAt(base, ["triage", "enabled"], true));
});