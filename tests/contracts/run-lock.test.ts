import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { makeFileRunLockStore } from "../../src/run/adapters/lock.ts";
import { makeFakeRunLockStore } from "../shared/run-lock-fake.ts";
import { runRunLockContract } from "./run-lock.contract.ts";

runRunLockContract({
    name: "in-memory",
    make: async () => ({
        store: makeFakeRunLockStore(),
        cleanup: async () => {},
    }),
});

runRunLockContract({
    name: "file",
    make: async () => {
        const directory = await mkdtemp(join(tmpdir(), "ralphie-lock-"));
        return {
            store: makeFileRunLockStore(join(directory, "state", "lock")),
            cleanup: () => rm(directory, { recursive: true, force: true }),
        };
    },
});