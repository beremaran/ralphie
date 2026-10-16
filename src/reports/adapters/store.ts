import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProblemReport, ReportStore } from "../ports.ts";
import { hasErrorCode } from "../../shared/error.ts";

export const makeReportStore = (root: string): ReportStore => {
    const file = (id: string) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid report id.");
        return join(root, `${id}.json`);
    };
    const read: ReportStore["read"] = async (id) => {
        try {
            return JSON.parse(
                await readFile(file(id), "utf8"),
            ) as ProblemReport;
        } catch (error) {
            if (hasErrorCode(error, "ENOENT")) return undefined;
            throw error;
        }
    };
    return {
        read,
        save: async (report) => {
            await mkdir(root, { recursive: true, mode: 0o700 });
            const path = file(report.id);
            await writeFile(`${path}.tmp`, JSON.stringify(report), {
                mode: 0o600,
            });
            await rename(`${path}.tmp`, path);
        },
        list: async () => {
            let names: string[];
            try {
                names = await readdir(root);
            } catch (error) {
                if (hasErrorCode(error, "ENOENT")) return [];
                throw error;
            }
            const reports: ProblemReport[] = [];
            for (const name of names.filter((name) =>
                /^[a-zA-Z0-9_-]+\.json$/.test(name),
            )) {
                const report = await read(name.slice(0, -5));
                if (report !== undefined) reports.push(report);
            }
            return reports.sort((a, b) =>
                b.createdAt.localeCompare(a.createdAt),
            );
        },
    };
};