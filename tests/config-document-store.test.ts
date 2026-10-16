import { expect, test } from "bun:test";
import {
    mkdtemp,
    readFile,
    rm,
    writeFile,
    symlink,
    lstat,
    chmod,
    stat,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { makeYamlDocumentStore } from "../src/config/adapters/yaml-document-store.ts";

const withStore = async (
    body: (
        directory: string,
        store: ReturnType<typeof makeYamlDocumentStore>,
    ) => Promise<void>,
) => {
    const directory = await mkdtemp(join(tmpdir(), "ralphie-editor-"));
    try {
        await body(directory, makeYamlDocumentStore(directory));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
};

test("an atomic save preserves symlink targets, mode and one rolling backup", () =>
    withStore(async (directory, store) => {
        const target = join(directory, "actual-config");
        await writeFile(target, "# original\n");
        await chmod(target, 0o666);
        await symlink(target, join(directory, "config.yaml"));
        const original = (await store.read("config"))!;
        await store.save("config", "# replacement\n", original.hash);
        expect(
            (await lstat(join(directory, "config.yaml"))).isSymbolicLink(),
        ).toBe(true);
        expect(await readFile(target, "utf8")).toBe("# replacement\n");
        expect(await readFile(`${target}.bak`, "utf8")).toBe("# original\n");
        expect((await stat(target)).mode & 0o777).toBe(0o666);
        const next = (await store.read("config"))!;
        await store.save("config", "# last\n", next.hash);
        expect(await readFile(`${target}.bak`, "utf8")).toBe("# replacement\n");
    }));

test("an outside edit conflicts and leaves the edited bytes untouched", () =>
    withStore(async (directory, store) => {
        await store.create("config", "# loaded\n");
        const loaded = (await store.read("config"))!;
        await writeFile(
            join(directory, "config.yaml"),
            "# edited outside Ralphie\n",
        );
        expect(
            (await store.save("config", "# stale browser\n", loaded.hash)).kind,
        ).toBe("conflict");
        expect((await store.read("config"))?.text).toBe(
            "# edited outside Ralphie\n",
        );
    }));

test("yaml validation resolves merge keys, strips BOM and rejects duplicate keys without echoing values", () =>
    withStore(async (_directory, store) => {
        expect(
            store.parse(
                "\uFEFFhistory:\n  <<: &base {keep: 4}\n  autoCleanup: false\n",
            ),
        ).toEqual({ history: { keep: 4, autoCleanup: false } });
        expect(() =>
            store.parse("approval: safe\napproval: SECRET_VALUE\n"),
        ).toThrow("DUPLICATE_KEY");
        try {
            store.parse("approval: safe\napproval: SECRET_VALUE\n");
        } catch (error) {
            expect(String(error)).not.toContain("SECRET_VALUE");
        }
    }));
test("rolling backup replacement never follows a pre-existing backup symlink", () =>
    withStore(async (directory, store) => {
        await store.create("config", "# old\n");
        const outside = join(directory, "unrelated");
        await writeFile(outside, "keep\n");
        await symlink(outside, join(directory, "config.yaml.bak"));
        const original = (await store.read("config"))!;
        await store.save("config", "# new\n", original.hash);
        expect(await readFile(outside, "utf8")).toBe("keep\n");
        expect(await readFile(join(directory, "config.yaml.bak"), "utf8")).toBe(
            "# old\n",
        );
    }));