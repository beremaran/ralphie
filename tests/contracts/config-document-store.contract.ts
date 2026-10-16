import { describe, expect, test } from "bun:test";
import type { ConfigDocumentStore } from "../../src/config/ports.ts";

export type ConfigStoreHarness = {
    readonly name: string;
    readonly make: () => Promise<{
        readonly store: ConfigDocumentStore;
        readonly cleanup: () => Promise<void>;
    }>;
};

export const runConfigDocumentStoreContract = (
    harness: ConfigStoreHarness,
): void => {
    describe(`ConfigDocumentStore contract: ${harness.name}`, () => {
        test("creates exclusively and rejects a stale hash without overwriting the document", async () => {
            const { store, cleanup } = await harness.make();
            try {
                expect(await store.read("repos/Owner/Repo")).toBeUndefined();
                expect(
                    await store.create(
                        "repos/Owner/Repo",
                        "# comments\nmerge: human\n",
                    ),
                ).toBe(true);
                expect(
                    await store.create("repos/Owner/Repo", "merge: auto\n"),
                ).toBe(false);
                const original = (await store.read("repos/Owner/Repo"))!;
                expect(original.text).toBe("# comments\nmerge: human\n");
                expect(
                    (
                        await store.save(
                            "repos/Owner/Repo",
                            "merge: auto\n",
                            original.hash,
                        )
                    ).kind,
                ).toBe("saved");
                expect(
                    (
                        await store.save(
                            "repos/Owner/Repo",
                            "merge: human\n",
                            original.hash,
                        )
                    ).kind,
                ).toBe("conflict");
                expect((await store.read("repos/Owner/Repo"))?.text).toBe(
                    "merge: auto\n",
                );
                expect(await store.listRepositories()).toEqual([
                    "Owner/Repo.yaml",
                ]);
                await store.remove("repos/Owner/Repo");
                expect(await store.read("repos/Owner/Repo")).toBeUndefined();
            } finally {
                await cleanup();
            }
        });
        test("concurrent saves from one hash allow only one winner", async () => {
            const { store, cleanup } = await harness.make();
            try {
                await store.create("config", "# original\n");
                const original = (await store.read("config"))!;
                const results = await Promise.all([
                    store.save("config", "# first\n", original.hash),
                    store.save("config", "# second\n", original.hash),
                ]);
                expect(results.map((result) => result.kind).sort()).toEqual([
                    "conflict",
                    "saved",
                ]);
            } finally {
                await cleanup();
            }
        });
        test("rejects arbitrary disk paths at the logical document boundary", async () => {
            const { store, cleanup } = await harness.make();
            try {
                for (const name of [
                    "../config",
                    "repos/../config",
                    "repos/owner/repo/extra",
                    "repos/owner/%2e%2e",
                    "/config",
                    "repos/owner/..",
                ])
                    await expect(store.create(name, "# nope")).rejects.toThrow(
                        "document name",
                    );
            } finally {
                await cleanup();
            }
        });
    });
};