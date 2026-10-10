import type { GitHubIssue } from "../../github/domain.ts";
import type { GitHubIssueRelationshipService } from "../../github/ports.ts";

/** Resolve native tracking blockers to their open leaf descendants. */
export const createNativeDependencyResolver = (
    relationships: GitHubIssueRelationshipService,
    checkCancellation: () => void,
) => {
    const collectTrackingLeaves = async (
        blocker: GitHubIssue,
        open: GitHubIssue[],
        visited: Set<string>,
    ): Promise<void> => {
        if (visited.has(blocker.url))
            throw new Error(`Cyclic native sub-issues: ${blocker.url}`);
        visited.add(blocker.url);
        const repository = new URL(blocker.url).pathname
            .split("/")
            .slice(1, 3)
            .join("/");
        const children = await relationships.listSubIssues(
            repository,
            blocker.number,
        );
        checkCancellation();
        for (const child of children)
            await collectBlockerLeaves(child, open, visited);
        visited.delete(blocker.url);
    };

    const collectBlockerLeaves = async (
        blocker: GitHubIssue,
        open: GitHubIssue[],
        visited: Set<string>,
    ): Promise<void> => {
        if (blocker.state === "closed") return;
        if (blocker.state !== "open")
            throw new Error(
                `Cannot determine native blocker state: ${blocker.url}`,
            );
        if ((blocker.subIssueCount ?? 0) === 0) {
            open.push(blocker);
            return;
        }
        await collectTrackingLeaves(blocker, open, visited);
    };

    const openLeaves = async (
        blockers: ReadonlyArray<GitHubIssue>,
    ): Promise<GitHubIssue[]> => {
        const open: GitHubIssue[] = [];
        for (const blocker of blockers)
            await collectBlockerLeaves(blocker, open, new Set());
        return open;
    };

    return { openLeaves };
};