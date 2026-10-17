import { useState } from "react";
import {
    Conversation,
    ConversationContent,
    ConversationEmptyState,
    ConversationScrollButton,
} from "@/components/ai-elements/conversation.tsx";
import {
    Message,
    MessageContent,
    MessageResponse,
} from "@/components/ai-elements/message.tsx";
import {
    Reasoning,
    ReasoningContent,
    ReasoningTrigger,
} from "@/components/ai-elements/reasoning.tsx";
import {
    Tool,
    ToolContent,
    ToolHeader,
    ToolInput,
    ToolOutput,
} from "@/components/ai-elements/tool.tsx";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
} from "@/components/ui/collapsible.tsx";
import { cn } from "@/lib/utils.ts";
import type {
    IssueView,
    RunProjection,
    SessionView,
} from "../projection/run.ts";
import { issueStateLabel } from "../projection/run-status.ts";
import { STATE_TEXT_CLASS } from "../run/issue-tree.tsx";
import type { TranscriptBlock } from "../projection/transcript.ts";
import {
    defaultSessionId,
    handOffCommentUrl,
    progressLabel,
    sessionGroups,
    sessionModel,
    settingsRows,
    usageLabel,
} from "./model.ts";

const WorkingDot = () => (
    <span
        role="img"
        aria-label="Working"
        className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-emerald-400"
    />
);

/** The prototype's working notice, shown while the selected session has the issue. */
const WorkingNotice = ({ role }: { role: string }) => (
    <div className="flex items-center gap-2 text-emerald-400 text-xs">
        <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
        {`${role} is working… (blocks arrive whole)`}
    </div>
);

const SessionChip = ({
    session,
    selected,
    onSelect,
}: {
    session: SessionView;
    selected: boolean;
    onSelect: () => void;
}) => {
    const usage = usageLabel(session.usage);
    return (
        <button
            type="button"
            aria-pressed={selected}
            onClick={onSelect}
            title={session.title}
            className={cn(
                "flex items-center gap-2 rounded-full border px-3 py-1 text-xs",
                selected
                    ? "border-foreground bg-secondary"
                    : "text-muted-foreground hover:bg-accent",
                session.failed && "border-destructive",
            )}
        >
            {session.working && <WorkingDot />}
            <span className="font-medium">{session.role}</span>
            <span>{sessionModel(session)}</span>
            {usage !== undefined && <span>{usage}</span>}
        </button>
    );
};

const SessionChips = ({
    run,
    issue,
    selected,
    onSelect,
}: {
    run: RunProjection;
    issue: IssueView;
    selected: string | undefined;
    onSelect: (id: string) => void;
}) => (
    <nav aria-label="Sessions" className="flex flex-col gap-2">
        {sessionGroups(run, issue).map((group) => (
            <div
                key={group.attempt}
                role="group"
                aria-label={group.label}
                className="flex flex-wrap items-center gap-2"
            >
                <span className="text-muted-foreground text-xs">
                    {group.label}
                </span>
                {group.sessions.map((session) => (
                    <SessionChip
                        key={session.id}
                        session={session}
                        selected={session.id === selected}
                        onSelect={() => onSelect(session.id)}
                    />
                ))}
            </div>
        ))}
    </nav>
);

const IssueSettings = ({
    run,
    issue,
}: {
    run: RunProjection;
    issue: IssueView;
}) => {
    const rows = settingsRows(run, issue);
    const changed = rows.filter((row) => row.changed).length;
    return (
        <Collapsible>
            <CollapsibleTrigger className="text-sm underline-offset-4 hover:underline">
                {changed === 0 ? "Settings" : `Settings · ${changed} changed`}
            </CollapsibleTrigger>
            <CollapsibleContent>
                <ul
                    aria-label="Issue settings"
                    className="mt-2 flex flex-col gap-1 text-xs"
                >
                    {rows.map((row) => (
                        <li
                            key={row.key}
                            data-changed={row.changed}
                            className="flex gap-2 rounded px-2 py-1 data-[changed=true]:bg-amber-100 data-[changed=true]:font-medium"
                        >
                            <span className="font-mono">{row.key}</span>
                            {row.value !== undefined && (
                                <span className="text-muted-foreground">
                                    {row.value}
                                </span>
                            )}
                            {row.changed && (
                                <span>changed since run start</span>
                            )}
                        </li>
                    ))}
                </ul>
            </CollapsibleContent>
        </Collapsible>
    );
};

const IssueHeader = ({
    run,
    issue,
}: {
    run: RunProjection;
    issue: IssueView;
}) => {
    const progress = progressLabel(issue);
    const handOff = handOffCommentUrl(run, issue);
    return (
        <header className="flex flex-col gap-2">
            <h2 className="font-semibold text-lg">{`#${issue.number} ${issue.title}`}</h2>
            <div className="flex flex-wrap items-center gap-3 text-sm">
                <span
                    className={
                        STATE_TEXT_CLASS[issue.state] ?? "text-muted-foreground"
                    }
                >
                    {issueStateLabel(issue.state)}
                </span>
                {progress !== undefined && <span>{progress}</span>}
                {issue.pullRequest !== undefined && (
                    <a
                        className="underline"
                        href={issue.pullRequest.url}
                        target="_blank"
                        rel="noreferrer"
                    >
                        {issue.pullRequest.number === undefined
                            ? "Pull request"
                            : `Pull request #${issue.pullRequest.number}`}
                    </a>
                )}
                {issue.handOff !== undefined && (
                    <span className="text-muted-foreground">
                        {`Handed off to ${issue.handOff.label}${issue.handOff.reason === "" ? "" : ` (${issue.handOff.reason})`}`}
                    </span>
                )}
                {handOff !== undefined && (
                    <a
                        className="underline"
                        href={handOff}
                        target="_blank"
                        rel="noreferrer"
                    >
                        Hand-off comment
                    </a>
                )}
            </div>
            <IssueSettings run={run} issue={issue} />
        </header>
    );
};

const Block = ({ block }: { block: TranscriptBlock }) => {
    switch (block.kind) {
        case "text":
            return (
                <Message from="assistant">
                    <MessageContent>
                        <MessageResponse>{block.text}</MessageResponse>
                    </MessageContent>
                </Message>
            );
        case "thinking":
            return (
                <Reasoning isStreaming={!block.done}>
                    <ReasoningTrigger />
                    <ReasoningContent>{block.text}</ReasoningContent>
                </Reasoning>
            );
        case "tool":
            return (
                <Tool>
                    <ToolHeader
                        type="dynamic-tool"
                        toolName={block.name}
                        state={
                            block.result === undefined
                                ? "input-available"
                                : block.result.isError
                                  ? "output-error"
                                  : "output-available"
                        }
                    />
                    <ToolContent>
                        <ToolInput input={block.input} />
                        <ToolOutput
                            output={
                                block.result?.isError === false
                                    ? block.result.output
                                    : undefined
                            }
                            errorText={
                                block.result?.isError === true
                                    ? block.result.output
                                    : undefined
                            }
                        />
                    </ToolContent>
                </Tool>
            );
        case "error":
            return (
                <p
                    role="alert"
                    className="rounded-md bg-destructive/10 px-3 py-2 text-destructive text-sm"
                >
                    {block.message}
                </p>
            );
    }
};

const Transcript = ({ session }: { session: SessionView | undefined }) => (
    <Conversation className="min-h-64 flex-1 rounded-md border md:min-h-0">
        <ConversationContent>
            {session === undefined ? (
                <ConversationEmptyState
                    title="No sessions yet"
                    description="A session's transcript appears here once it starts."
                />
            ) : session.blocks.length === 0 ? (
                session.working ? (
                    <WorkingNotice role={session.role} />
                ) : (
                    <ConversationEmptyState
                        title="Nothing recorded yet"
                        description="Blocks appear whole as the session finishes them."
                    />
                )
            ) : (
                <>
                    {session.blocks.map((block) => (
                        <Block key={block.id} block={block} />
                    ))}
                    {session.working && <WorkingNotice role={session.role} />}
                </>
            )}
        </ConversationContent>
        <ConversationScrollButton aria-label="Scroll to the latest block" />
    </Conversation>
);

/**
 * One issue's header, session chips and the selected session's transcript.
 * Follows the working session (else the latest) until a chip is chosen.
 */
export const TranscriptPane = ({
    run,
    issue: number,
}: {
    readonly run: RunProjection;
    readonly issue: number;
}) => {
    const [chosen, setChosen] = useState<{ issue: number; id: string }>();
    const issue = run.issues[number];
    if (issue === undefined)
        return (
            <section aria-label={`Issue #${number}`} className="p-4">
                <p className="text-muted-foreground">{`Issue #${number} is not in this run.`}</p>
            </section>
        );
    const selected =
        chosen?.issue === number && issue.sessionIds.includes(chosen.id)
            ? chosen.id
            : defaultSessionId(run, issue);
    return (
        <section
            aria-label={`Issue #${number}`}
            className="flex h-full min-h-0 min-w-0 flex-col gap-3"
        >
            <IssueHeader run={run} issue={issue} />
            <SessionChips
                run={run}
                issue={issue}
                selected={selected}
                onSelect={(id) => setChosen({ issue: number, id })}
            />
            <Transcript
                session={
                    selected === undefined ? undefined : run.sessions[selected]
                }
            />
        </section>
    );
};