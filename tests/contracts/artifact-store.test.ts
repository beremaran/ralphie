import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
    makeDurableIssueArtifactStore,
    makeIssueArtifactStore,
} from "../../src/issues/app/artifacts.ts";
import { nodeIssueArtifactFileSystem } from "../../src/issues/adapters/artifact-file-system.ts";
import { makeRunLayout } from "../../src/run/adapters/layout.ts";
import { countingIds } from "../shared/test-values.ts";
import { issueArtifactStoreContract } from "./artifact-store.contract.ts";

const memoryHarness = {
    name: "in-memory",
    make: async () => ({
        store: await makeIssueArtifactStore(42),
        cleanup: async () => {},
    }),
};
issueArtifactStoreContract(memoryHarness);
issueArtifactIntentContract(memoryHarness);

const durableHarness: ArtifactStoreHarness = {
    name: "durable",
    loadSaved: async (state) => {
        const workspace = await mkdtemp(join(tmpdir(), "ralphie-artifacts-"));
        const layout = makeRunLayout(
            workspace,
            "contract-run",
            join(workspace, "runs"),
        );
        const path = layout.issueArtifactsPath(42);
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, JSON.stringify(state));
        const store = await makeDurableIssueArtifactStore(
            42,
            { repository: "owner/repo" },
            {
                fileSystem: nodeIssueArtifactFileSystem,
                layout,
                ids: countingIds("temp"),
            },
        );
        return {
            store,
            readSaved: async () => JSON.parse(await readFile(path, "utf8")),
            cleanup: async () => {
                await rm(workspace, { recursive: true, force: true });
            },
        };
    },
    make: async () => {
        const workspace = await mkdtemp(join(tmpdir(), "ralphie-artifacts-"));
        const store = await makeDurableIssueArtifactStore(
            42,
            { repository: "owner/repo" },
            {
                fileSystem: nodeIssueArtifactFileSystem,
                layout: makeRunLayout(
                    workspace,
                    "contract-run",
                    join(workspace, "runs"),
                ),
                ids: countingIds("temp"),
            },
        );
        return {
            store,
            cleanup: async () => {
                await rm(workspace, { recursive: true, force: true });
            },
        };
    },
};
issueArtifactStoreContract(durableHarness);
issueArtifactIntentContract(durableHarness);
import {
    issueArtifactIntentContract,
    type ArtifactStoreHarness,
} from "./artifact-store.contract.ts";