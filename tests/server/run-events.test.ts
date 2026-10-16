import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { makeRunEventSource } from "../../src/server/adapters/run-events.ts";
import { temporaryDirectory } from "../shared/config-fixture.ts";

test("the events source reads a run's events.jsonl and reports a missing run as no text", async () => {
    const root = await temporaryDirectory();
    const directory = join(root, "run-1");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "events.jsonl"), '{"n":0}\n');
    const source = makeRunEventSource((_repository, runId) =>
        join(root, runId, "events.jsonl"),
    );
    expect(await source.read("owner/repo", "run-1")).toBe('{"n":0}\n');
    expect(await source.read("owner/repo", "missing")).toBeUndefined();
    expect(await source.read("owner/repo", "../escape")).toBeUndefined();
});