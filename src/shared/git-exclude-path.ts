import { join, resolve } from "node:path";

import { hasErrorCode } from "./error.ts";

type ReadText = (path: string) => Promise<string | undefined>;

/** Resolve Git's local exclude file for ordinary checkouts and linked worktrees. */
export const gitExcludePath = async (
    repositoryPath: string,
    readText: ReadText,
): Promise<string> => {
    const dotGit = join(repositoryPath, ".git");
    let gitFile: string | undefined;
    try {
        gitFile = await readText(dotGit);
    } catch (error) {
        if (!hasErrorCode(error, "EISDIR")) throw error;
    }
    const gitDirectory = gitFile?.startsWith("gitdir: ")
        ? resolve(repositoryPath, gitFile.slice("gitdir: ".length).trim())
        : dotGit;
    const commonDirectory = await readText(join(gitDirectory, "commondir"));
    return join(
        commonDirectory === undefined
            ? gitDirectory
            : resolve(gitDirectory, commonDirectory.trim()),
        "info",
        "exclude",
    );
};