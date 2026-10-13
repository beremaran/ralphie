import type {
    RunLockContents,
    RunLockRecord,
    RunLockStore,
} from "../../src/run/ports.ts";

export type FakeRunLockStore = RunLockStore & {
    /** The record currently held, or undefined when the lock is free. */
    readonly held: () => RunLockContents;
    /** Seed the lock as if another process had taken it. */
    readonly seed: (
        contents: Exclude<RunLockContents, { kind: "absent" }>,
    ) => void;
};

/** In-memory `RunLockStore`; `alive` decides which pids count as running. */
export const makeFakeRunLockStore = (
    alive: (pid: number) => boolean = () => false,
): FakeRunLockStore => {
    let contents: RunLockContents = { kind: "absent" };
    return {
        create: async (record: RunLockRecord) => {
            if (contents.kind !== "absent") return false;
            contents = { kind: "held", record };
            return true;
        },
        read: async () => contents,
        remove: async () => {
            contents = { kind: "absent" };
        },
        isAlive: alive,
        held: () => contents,
        seed: (seeded) => {
            contents = seeded;
        },
    };
};