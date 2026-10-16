import { errorMessage } from "../../shared/error.ts";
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
export type NativeBlockers = {
    readonly blockers: ReadonlyArray<GitHubIssue>;
    readonly reason?: string;
};

/** Read-only blocker reconciliation shared by scheduling and queue preview. */
export const readNativeBlockers = async (
    relationships: GitHubIssueRelationshipService,
    repository: string,
    issue: GitHubIssue,
    checkCancellation: () => void = () => {},
): Promise<NativeBlockers> => {
    try {
        const blockers = await relationships.listBlockedBy(
            repository,
            issue.number,
        );
        checkCancellation();
        const unreadable = blockers.filter(
            (blocker) => blocker.state !== "open" && blocker.state !== "closed",
        );
        if (unreadable.length > 0)
            return {
                blockers: unreadable,
                reason: `Cannot determine native blocker states: ${unreadable.map((blocker) => blocker.url).join(", ")}.`,
            };
        const open = await createNativeDependencyResolver(
            relationships,
            checkCancellation,
        ).openLeaves(blockers);
        if (open.length === 0) return { blockers: [] };
        const names = open.map((blocker) =>
            blocker.url ===
            `https://github.com/${repository}/issues/${blocker.number}`
                ? `#${blocker.number}`
                : blocker.url,
        );
        return {
            blockers: open,
            reason: `Blocked by open ${open.length === 1 ? "issue" : "issues"} ${names.join(", ")}.`,
        };
    } catch (error) {
        checkCancellation();
        return {
            blockers: [],
            reason: `Cannot read native blockers for #${issue.number}: ${errorMessage(error)}`,
        };
    }
};