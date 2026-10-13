import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { renderSchemas, SCHEMA_DIRECTORY } from "../scripts/schema-generate.ts";
import { renderInitConfig } from "../src/config/init.ts";
import { applyModeline, schemaUrl } from "../src/config/modeline.ts";

describe("config JSON Schemas", () => {
    test("committed files match freshly generated ones", async () => {
        for (const [name, content] of Object.entries(renderSchemas())) {
            const committed = await readFile(
                join(SCHEMA_DIRECTORY, name),
                "utf8",
            );
            expect(
                committed,
                `${name} is stale: run bun run schema:generate`,
            ).toBe(content);
        }
    });
});

describe("applyModeline", () => {
    const options = { schema: "config", version: "1.2.3" } as const;

    test("adds the modeline when asked to", () => {
        expect(
            applyModeline("a: 1\n", { ...options, addIfMissing: true }),
        ).toBe(
            `# yaml-language-server: $schema=${schemaUrl("config", "1.2.3")}\na: 1\n`,
        );
    });

    test("leaves a file without one alone otherwise", () => {
        expect(
            applyModeline("a: 1\n", { ...options, addIfMissing: false }),
        ).toBe("a: 1\n");
    });

    test("rewrites a Ralphie modeline from another version", () => {
        const old = `# yaml-language-server: $schema=${schemaUrl("repository", "0.1.0")}\na: 1\n`;
        expect(applyModeline(old, { ...options, addIfMissing: false })).toBe(
            `# yaml-language-server: $schema=${schemaUrl("repository", "1.2.3")}\na: 1\n`,
        );
    });

    test("never touches a modeline that points elsewhere", () => {
        const other =
            "# yaml-language-server: $schema=https://example.com/s.json\na: 1\n";
        expect(applyModeline(other, { ...options, addIfMissing: true })).toBe(
            other,
        );
    });

    test("init writes the modeline for the running version", () => {
        expect(renderInitConfig(["claude"], "9.9.9").split("\n")[0]).toBe(
            `# yaml-language-server: $schema=${schemaUrl("config", "9.9.9")}`,
        );
    });
});