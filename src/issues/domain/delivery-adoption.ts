/**
 * Whether an open draft's delivery branch can be adopted by a later run (ADR-0009).
 *
 * Ralphie writes a `Ralphie-Run: <run-id>` trailer on every candidate and
 * base-merge commit, so a branch whose every commit since the merge base has
 * one, or is a merge, holds only Ralphie's own work. Anything else was written
 * by a person and is not adopted.
 */

export type DeliveryCommit = {
    readonly sha: string;
    /** Parent count; a merge commit has two or more. */
    readonly parents: number;
    readonly message: string;
};

export type DeliveryAdoptionVerdict =
    | { readonly adoptable: true }
    | { readonly adoptable: false; readonly unowned: ReadonlyArray<string> };

const RUN_TRAILER = /^Ralphie-Run: \S+$/m;

export const deliveryBranchFor = (issueNumber: number): string =>
    `ralphie/issue-${issueNumber}`;

const ownedByRalphie = (commit: DeliveryCommit): boolean =>
    commit.parents > 1 || RUN_TRAILER.test(commit.message);

export const adoptionVerdict = (
    commits: ReadonlyArray<DeliveryCommit>,
): DeliveryAdoptionVerdict => {
    const unowned = commits
        .filter((commit) => !ownedByRalphie(commit))
        .map(({ sha }) => sha);
    if (commits.length === 0 || unowned.length > 0) {
        return { adoptable: false, unowned };
    }
    return { adoptable: true };
};