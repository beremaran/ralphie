import { createContext, useContext, useRef } from "react";
import { Badge } from "../components/ui/badge.tsx";
import type { BlockerNode } from "../projection/blockers.ts";
import type { IssueView, RunProjection } from "../projection/run.ts";
import { issueStateLabel } from "../projection/run-status.ts";

type TreeContext = {
    readonly run: RunProjection;
    readonly selectedIssue?: number;
    readonly onSelectIssue?: (issue: number) => void;
    /** Row buttons by issue number, so a chip can move focus to its issue. */
    readonly rows: Map<number, HTMLButtonElement>;
};

const Tree = createContext<TreeContext | undefined>(undefined);

const useTree = (): TreeContext => {
    const tree = useContext(Tree);
    if (tree === undefined) throw new Error("IssueTree context missing.");
    return tree;
};

const BADGE_CLASS: Partial<Record<IssueView["state"], string>> = {
    running: "bg-emerald-500/15 text-emerald-300",
    stalled: "bg-destructive/15 text-destructive",
    "hand-off": "bg-amber-500/15 text-amber-300",
    failed: "bg-destructive/15 text-destructive",
    interrupted: "bg-destructive/15 text-destructive",
    "awaiting-merge": "bg-sky-500/15 text-sky-300",
    completed: "bg-sky-500/15 text-sky-300",
};

/** The state's text color without the badge, as the transcript header shows it. */
export const STATE_TEXT_CLASS: Partial<Record<IssueView["state"], string>> = {
    running: "text-emerald-300",
    stalled: "text-destructive",
    "hand-off": "text-amber-300",
    failed: "text-destructive",
    interrupted: "text-destructive",
    "awaiting-merge": "text-sky-300",
    completed: "text-sky-300",
};

/** The state, or for a hand-off the triage label and reason it was handed off with. */
const StateBadge = ({ issue }: { issue: IssueView }) => {
    const handOff = issue.handOff;
    const text =
        handOff === undefined
            ? issueStateLabel(issue.state)
            : [handOff.label, handOff.reason]
                  .filter((part) => part !== "")
                  .join(" · ");
    return (
        <Badge
            className={
                BADGE_CLASS[issue.state] ?? "bg-muted text-muted-foreground"
            }
            title={handOff?.summary || issue.outcome}
        >
            {text}
        </Badge>
    );
};

/** `also blocked by #m`; with selection wired, it selects and focuses #m. */
const BlockerChip = ({ issue }: { issue: number }) => {
    const { onSelectIssue, rows } = useTree();
    const label = `also blocked by #${issue}`;
    if (onSelectIssue === undefined)
        return (
            <Badge variant="outline" className="text-muted-foreground">
                {label}
            </Badge>
        );
    return (
        <Badge asChild variant="outline" className="text-muted-foreground">
            <button
                type="button"
                className="hover:bg-accent"
                onClick={() => {
                    onSelectIssue(issue);
                    rows.get(issue)?.focus();
                }}
            >
                {label}
            </button>
        </Badge>
    );
};

const RowLabel = ({ issue, depth }: { issue: IssueView; depth: number }) => (
    <>
        {depth > 0 && (
            <span aria-hidden className="shrink-0 text-muted-foreground">
                └
            </span>
        )}
        <span className="shrink-0 text-muted-foreground">
            {`#${issue.number}`}
        </span>
        <span className="min-w-0 flex-1 truncate">{issue.title}</span>
        {issue.working && (
            <span
                role="img"
                aria-label="Working"
                title="Working"
                className="size-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400"
            />
        )}
        <StateBadge issue={issue} />
    </>
);

/** The row's `#n`, title, dot and badge; a button only when selection is wired. */
const RowTarget = ({ issue, depth }: { issue: IssueView; depth: number }) => {
    const { onSelectIssue, rows } = useTree();
    const className = "flex min-w-0 flex-1 items-center gap-2 text-left";
    if (onSelectIssue === undefined)
        return (
            <span className={className}>
                <RowLabel issue={issue} depth={depth} />
            </span>
        );
    return (
        <button
            type="button"
            className={className}
            aria-label={`#${issue.number} ${issue.title}`}
            ref={(element) => {
                if (element === null) rows.delete(issue.number);
                else rows.set(issue.number, element);
            }}
            onClick={() => onSelectIssue(issue.number)}
        >
            <RowLabel issue={issue} depth={depth} />
        </button>
    );
};

const IssueRow = ({ node, depth }: { node: BlockerNode; depth: number }) => {
    const { run, selectedIssue } = useTree();
    const issue = run.issues[node.issue];
    if (issue === undefined) return null;
    const selected = selectedIssue === issue.number;
    return (
        <li
            role="treeitem"
            aria-label={`#${issue.number} ${issue.title}`}
            aria-selected={selected}
            aria-expanded={node.children.length > 0 ? true : undefined}
        >
            <div
                className={`flex flex-wrap items-center gap-2 rounded px-2 py-1 ${selected ? "bg-accent" : ""}`}
            >
                <RowTarget issue={issue} depth={depth} />
                {node.alsoBlockedBy.map((blocker) => (
                    <BlockerChip key={blocker} issue={blocker} />
                ))}
            </div>
            {node.children.length > 0 && (
                <Branch nodes={node.children} depth={depth + 1} />
            )}
        </li>
    );
};

const Branch = ({
    nodes,
    depth,
}: {
    nodes: ReadonlyArray<BlockerNode>;
    depth: number;
}) => (
    <ul role="group" className="flex flex-col gap-1 pl-5">
        {nodes.map((node) => (
            <IssueRow key={node.issue} node={node} depth={depth} />
        ))}
    </ul>
);

/**
 * The run's issues as the blocker tree: `#n`, title, working dot, state badge,
 * and `also blocked by #m` chips that select and focus those issues.
 */
export const IssueTree = ({
    run,
    nodes,
    selectedIssue,
    onSelectIssue,
}: {
    readonly run: RunProjection;
    readonly nodes: ReadonlyArray<BlockerNode>;
    readonly selectedIssue?: number;
    readonly onSelectIssue?: (issue: number) => void;
}) => {
    const rows = useRef(new Map<number, HTMLButtonElement>()).current;
    return (
        <Tree.Provider
            value={{
                run,
                rows,
                ...(selectedIssue === undefined ? {} : { selectedIssue }),
                ...(onSelectIssue === undefined ? {} : { onSelectIssue }),
            }}
        >
            {nodes.length === 0 ? (
                <p className="text-muted-foreground">
                    {run.activity ?? "No issues yet."}
                </p>
            ) : (
                <ul
                    role="tree"
                    aria-label="Issues"
                    className="flex flex-col gap-1"
                >
                    {nodes.map((node) => (
                        <IssueRow key={node.issue} node={node} depth={0} />
                    ))}
                </ul>
            )}
        </Tree.Provider>
    );
};