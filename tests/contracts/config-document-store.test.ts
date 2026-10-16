import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runConfigDocumentStoreContract } from "./config-document-store.contract.ts";
import { makeYamlDocumentStore } from "../../src/config/adapters/yaml-document-store.ts";
import { makeMemoryConfigDocumentStore } from "../shared/fake-config-document-store.ts";

runConfigDocumentStoreContract({
    name: "memory",
    make: async () => ({
        store: makeMemoryConfigDocumentStore(),
        cleanup: async () => {},
    }),
});
runConfigDocumentStoreContract({
    name: "disk",
    make: async () => {
        const directory = await mkdtemp(join(tmpdir(), "ralphie-config-"));
        return {
            store: makeYamlDocumentStore(directory),
            cleanup: () => rm(directory, { recursive: true, force: true }),
        };
    },
});