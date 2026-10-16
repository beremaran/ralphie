import { expect, test } from "bun:test";
import { readAt, writeAt } from "../src/settings/document.ts";

const starter = `# yaml-language-server: $schema=https://example.test/config.schema.json
# Global settings. Comments here must survive every form edit.
maxIssuesInFlight: 4 # the cap
workspace: ~/.ralphie

# Harness roles
roles:
  # the default harness for every role
  default: claude
  implementer: # keep this comment
    harness: codex
    model: gpt-5
harnesses:
  claude:
    model: opus
`;

test("reads a value at a path and reports absent paths as undefined", () => {
    expect(readAt(starter, ["maxIssuesInFlight"])).toBe(4);
    expect(readAt(starter, ["roles", "implementer", "harness"])).toBe("codex");
    expect(readAt(starter, ["roles", "reviewer"])).toBeUndefined();
    expect(readAt("roles: [", ["roles"])).toBeUndefined();
});

// yaml moves a comment that trails a collection key onto the line below it.
const relocated = starter.replace(
    "  implementer: # keep this comment\n",
    "  implementer:\n    # keep this comment\n",
);

test("a scalar edit keeps every comment and changes only its own line", () => {
    const next = writeAt(starter, ["maxIssuesInFlight"], 6);
    expect(next).toBe(
        relocated.replace(
            "maxIssuesInFlight: 4 # the cap",
            "maxIssuesInFlight: 6 # the cap",
        ),
    );
});

test("setting a shared assignment adds one key and keeps the comments of its neighbours", () => {
    const next = writeAt(starter, ["roles", "reviewer"], "codex");
    expect(next).toContain(
        "  # the default harness for every role\n  default: claude\n",
    );
    expect(next).toContain("  implementer:\n    # keep this comment\n");
    expect(next).toContain("    harness: codex\n    model: gpt-5\n");
    expect(next).toContain("  reviewer: codex\n");
    expect(readAt(next, ["roles", "reviewer"])).toBe("codex");
});

test("a nested edit creates missing parent maps and keeps the other keys", () => {
    const next = writeAt(
        starter,
        ["harnesses", "opencode", "experimental"],
        true,
    );
    expect(readAt(next, ["harnesses", "opencode", "experimental"])).toBe(true);
    expect(readAt(next, ["harnesses", "claude", "model"])).toBe("opus");
    expect(next).toContain(
        "# Global settings. Comments here must survive every form edit.",
    );
});

test("writing undefined deletes the key and keeps the comments that remain", () => {
    const next = writeAt(starter, ["workspace"], undefined);
    expect(readAt(next, ["workspace"])).toBeUndefined();
    expect(next).toContain("# the cap");
    expect(next).toContain("# Harness roles");
});

test("a scalar in the way of a nested path is replaced with a map", () => {
    const next = writeAt(starter, ["roles", "default", "model"], "sonnet");
    expect(readAt(next, ["roles", "default", "model"])).toBe("sonnet");
});

test("an empty document takes the first key", () => {
    expect(writeAt("", ["workspace"], "/srv/ralphie")).toBe(
        "workspace: /srv/ralphie\n",
    );
});

test("the document after a round trip parses back to the same values", () => {
    const edited = writeAt(
        writeAt(starter, ["triage", "enabled"], true),
        ["labels", "wontfix"],
        "skip",
    );
    expect(readAt(edited, ["triage", "enabled"])).toBe(true);
    expect(readAt(edited, ["labels", "wontfix"])).toBe("skip");
    expect(readAt(edited, ["roles", "implementer", "model"])).toBe("gpt-5");
});