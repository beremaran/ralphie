import type { RunProjection } from "./run.ts";

/** One row of the issue list: an issue under its first in-run blocker. */
export type BlockerNode = {
    readonly issue: number;
    /** In-run blockers other than the one it is nested under. */
    readonly alsoBlockedBy: ReadonlyArray<number>;
    readonly children: ReadonlyArray<BlockerNode>;
};

type Edges = Readonly<Record<number, ReadonlyArray<number>>>;

const inRunBlockers = (
    run: RunProjection,
    extra: Edges,
    issue: number,
): number[] => {
    const named = [
        ...(run.issues[issue]?.blockers ?? []),
        ...(extra[issue] ?? []),
    ];
    return [...new Set(named)].filter(
        (blocker) => blocker !== issue && run.issues[blocker] !== undefined,
    );
};

/** The issues on the parent chain from `issue` that close a cycle, if any. */
const cycleFrom = (
    parents: ReadonlyMap<number, number>,
    issue: number,
): number[] | undefined => {
    const seen: number[] = [];
    let current: number | undefined = issue;
    while (current !== undefined) {
        const at = seen.indexOf(current);
        if (at !== -1) return seen.slice(at);
        seen.push(current);
        current = parents.get(current);
    }
    return undefined;
};

/** Each issue's parent; a cycle is broken at its member first in queue order. */
const parentsOf = (
    run: RunProjection,
    blockers: ReadonlyMap<number, number[]>,
): Map<number, number> => {
    const parents = new Map<number, number>();
    for (const issue of run.issueOrder) {
        const first = blockers.get(issue)?.[0];
        if (first !== undefined) parents.set(issue, first);
    }
    for (const issue of run.issueOrder) {
        const cycle = cycleFrom(parents, issue);
        if (cycle === undefined) continue;
        const order = (member: number) => run.issueOrder.indexOf(member);
        const head = [...cycle].sort((a, b) => order(a) - order(b))[0]!;
        parents.delete(head);
    }
    return parents;
};

/**
 * The run's issues as a forest: roots have no blocker inside the run, and each
 * other issue nests under its first in-run blocker with the rest listed.
 * `extra` adds blocker edges from outside the records, such as the queue
 * preview's. Siblings keep queue order.
 */
export const blockerTree = (
    run: RunProjection,
    extra: Edges = {},
): BlockerNode[] => {
    const blockers = new Map(
        run.issueOrder.map((issue) => [
            issue,
            inRunBlockers(run, extra, issue),
        ]),
    );
    const parents = parentsOf(run, blockers);
    const build = (issue: number): BlockerNode => {
        const parent = parents.get(issue);
        return {
            issue,
            alsoBlockedBy: (blockers.get(issue) ?? []).filter(
                (blocker) => blocker !== parent,
            ),
            children: run.issueOrder
                .filter((child) => parents.get(child) === issue)
                .map(build),
        };
    };
    return run.issueOrder.filter((issue) => !parents.has(issue)).map(build);
};