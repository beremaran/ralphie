#!/usr/bin/env bun

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import {
    configFileSchema,
    repositoryFileSchema,
} from "../src/config/settings.ts";

/**
 * `bun run schema:generate`: writes the JSON Schemas of both config files to
 * `schema/`. They are committed (and kept out of the npm package) so editors
 * can fetch them through the `yaml-language-server` modeline.
 */
export const SCHEMA_DIRECTORY = join(import.meta.dir, "..", "schema");

export const renderSchemas = (): Readonly<Record<string, string>> => ({
    "config.schema.json": `${JSON.stringify(z.toJSONSchema(configFileSchema, { io: "input" }), null, 2)}\n`,
    "repository.schema.json": `${JSON.stringify(z.toJSONSchema(repositoryFileSchema, { io: "input" }), null, 2)}\n`,
});

if (import.meta.main) {
    await mkdir(SCHEMA_DIRECTORY, { recursive: true });
    for (const [name, content] of Object.entries(renderSchemas())) {
        await writeFile(join(SCHEMA_DIRECTORY, name), content);
    }
}