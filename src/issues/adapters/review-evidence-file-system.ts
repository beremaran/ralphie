import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ReviewEvidenceFiles } from "../app/review-evidence.ts";
import { gitExcludePath } from "../../shared/git-exclude-path.ts";
import { hasErrorCode } from "../../shared/error.ts";

const EVIDENCE_DIRECTORY = ".ralphie-review";

/** Add the evidence directory to the checkout's local exclude list. */
const excludeEvidenceDirectory = async (
    repositoryPath: string,
): Promise<void> => {
    const file = await gitExcludePath(repositoryPath, async (path) => {
        try {
            return await readFile(path, "utf8");
        } catch (error) {
            if (hasErrorCode(error, "ENOENT")) return undefined;
            throw error;
        }
    });
    const infoDirectory = dirname(file);
    const entry = `/${EVIDENCE_DIRECTORY}/`;
    let current = "";
    try {
        current = await readFile(file, "utf8");
    } catch (error) {
        if (!hasErrorCode(error, "ENOENT")) throw error;
    }
    if (current.split("\n").includes(entry)) return;
    await mkdir(infoDirectory, { recursive: true });
    const separator = current === "" || current.endsWith("\n") ? "" : "\n";
    await writeFile(file, `${current}${separator}${entry}\n`, "utf8");
};

/** Writes review evidence under `.ralphie-review/`, excluded from git. */
export const nodeReviewEvidenceFiles: ReviewEvidenceFiles = {
    publish: async ({ repositoryPath, name, contents }) => {
        await excludeEvidenceDirectory(repositoryPath);
        const directory = join(repositoryPath, EVIDENCE_DIRECTORY);
        await mkdir(directory, { recursive: true });
        const path = join(directory, name);
        await writeFile(path, contents, "utf8");
        return {
            path,
            remove: async () => {
                await rm(directory, { recursive: true, force: true });
            },
        };
    },
};