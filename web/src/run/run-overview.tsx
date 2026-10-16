import type { RunView } from "../../../src/server/ports.ts";
import { type RunBanner, runBanner } from "../projection/banner.ts";
import { type BlockerNode, blockerTree } from "../projection/blockers.ts";
import type { RunProjection } from "../projection/run.ts";

const BANNER_TEXT: Record<Exclude<RunBanner["kind"], "stalled">, string> = {
    interrupted: "This run was interrupted. Resume or end it.",
    stopping: "Stopping: in-flight issues finish, then the run ends.",
    paused: "Paused: no new issue starts until you resume.",
};

const bannerText = (banner: RunBanner): string =>
    banner.kind === "stalled" ? banner.message : BANNER_TEXT[banner.kind];

const IssueRow = ({ node, run }: { node: BlockerNode; run: RunProjection }) => {
    const issue = run.issues[node.issue];
    if (issue === undefined) return null;
    return (
        <li>
            <span>{`#${issue.number} ${issue.title}`}</span>
            <span className="text-muted-foreground">{` · ${issue.state}`}</span>
            {issue.working && <span title="Working"> ●</span>}
            {node.alsoBlockedBy.length > 0 && (
                <span className="text-muted-foreground">
                    {` · also blocked by ${node.alsoBlockedBy.map((n) => `#${n}`).join(", ")}`}
                </span>
            )}
            {node.children.length > 0 && (
                <IssueTree nodes={node.children} run={run} />
            )}
        </li>
    );
};

const IssueTree = ({
    nodes,
    run,
}: {
    nodes: ReadonlyArray<BlockerNode>;
    run: RunProjection;
}) => (
    <ul className="flex flex-col gap-1 pl-4">
        {nodes.map((node) => (
            <IssueRow key={node.issue} node={node} run={run} />
        ))}
    </ul>
);

/**
 * A run's banner and its issues as the blocker tree. A plain rendering of the
 * projection, shared by the live Run tab and history replay.
 */
export const RunOverview = ({
    run,
    live,
}: {
    readonly run: RunProjection;
    /** The server's view of a live or interrupted run; absent for a past run. */
    readonly live?: RunView;
}) => {
    const banner = runBanner(run, live);
    return (
        <section aria-label="Run" className="flex flex-col gap-4 p-8">
            {banner !== undefined && (
                <p role="status" className="rounded border px-3 py-2">
                    {bannerText(banner)}
                </p>
            )}
            <IssueTree nodes={blockerTree(run)} run={run} />
        </section>
    );
};