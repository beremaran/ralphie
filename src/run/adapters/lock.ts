import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { RunLockRecord, RunLockStore } from "../ports.ts";

const isRecord = (value: unknown): value is RunLockRecord => {
    if (typeof value !== "object" || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return (
        typeof candidate.pid === "number" &&
        Number.isInteger(candidate.pid) &&
        (candidate.kind === "drain" || candidate.kind === "server") &&
        (candidate.url === undefined || typeof candidate.url === "string") &&
        typeof candidate.startedAt === "string"
    );
};

const hasCode = (error: unknown, code: string): boolean =>
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code;

/** The lock as one file, created exclusively; liveness is a signal-0 probe. */
export const makeFileRunLockStore = (path: string): RunLockStore => ({
    create: async (record) => {
        await mkdir(dirname(path), { recursive: true });
        try {
            await writeFile(path, `${JSON.stringify(record)}\n`, {
                flag: "wx",
            });
            return true;
        } catch (error) {
            if (hasCode(error, "EEXIST")) return false;
            throw error;
        }
    },
    read: async () => {
        let text: string;
        try {
            text = await readFile(path, "utf8");
        } catch (error) {
            if (hasCode(error, "ENOENT")) return { kind: "absent" };
            throw error;
        }
        try {
            const parsed: unknown = JSON.parse(text);
            return isRecord(parsed)
                ? { kind: "held", record: parsed }
                : { kind: "unreadable" };
        } catch {
            return { kind: "unreadable" };
        }
    },
    remove: async () => {
        await rm(path, { force: true });
    },
    isAlive: (pid) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            // EPERM: the process exists but belongs to someone else.
            return hasCode(error, "EPERM");
        }
    },
});