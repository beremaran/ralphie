import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import type { ProblemReport } from "../../../src/reports/ports.ts";
import { requestJson } from "../api/client.ts";
import { CONTROL_CLASS } from "../components/ui/control.ts";

type Harness = "claude" | "codex" | "opencode";
const post = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
});
const permissionHint = (harness: Harness) =>
    harness === "opencode"
        ? "OpenCode runs with full permissions in the managed repair checkout."
        : "The repair runs under the harness's safe unattended mode.";
const reportKey = ["problem-reports"] as const;
const ResultLinks = ({ report }: { readonly report: ProblemReport }) => (
    <>
        {report.issueUrl !== undefined && (
            <a
                className="underline"
                href={report.issueUrl}
                target="_blank"
                rel="noreferrer"
            >
                Issue
            </a>
        )}
        {report.prUrl !== undefined && (
            <a
                className="underline"
                href={report.prUrl}
                target="_blank"
                rel="noreferrer"
            >
                Pull request
            </a>
        )}
    </>
);

/** The exact locally persisted bundle is previewed before any external action. */
const ReportDialog = ({
    runId,
    issue,
    onClose,
}: {
    readonly runId: string;
    readonly issue?: number;
    readonly onClose: () => void;
}) => {
    const client = useQueryClient();
    const [description, setDescription] = useState("");
    const [transcripts, setTranscripts] = useState(false);
    const [harness, setHarness] = useState<Harness>("claude");
    const [model, setModel] = useState("");
    const [draft, setDraft] = useState<ProblemReport>();
    const [submitted, setSubmitted] = useState<ProblemReport>();
    const preview = useMutation({
        mutationFn: async () => {
            const result = await requestJson<{ report: ProblemReport }>(
                "/api/reports/preview",
                post({
                    runId,
                    ...(issue === undefined ? {} : { issue }),
                    description,
                    includeTranscripts: transcripts,
                }),
            );
            setDraft(result.report);
            const assignment = result.report.bundle.assignments?.implementer;
            if (
                assignment !== undefined &&
                ["claude", "codex", "opencode"].includes(assignment.harness)
            ) {
                setHarness(assignment.harness as Harness);
                setModel(assignment.model ?? "");
            }
        },
    });
    const send = useMutation({
        mutationFn: async (action: "report" | "fix") => {
            if (draft === undefined) return;
            const result = await requestJson<{ report: ProblemReport }>(
                `/api/reports/${draft.id}`,
                post({
                    action,
                    ...(action === "fix"
                        ? {
                              harness,
                              ...(model.trim() === ""
                                  ? {}
                                  : { model: model.trim() }),
                          }
                        : {}),
                }),
            );
            setSubmitted(result.report);
            await client.invalidateQueries({ queryKey: reportKey });
        },
    });
    const failure = preview.error ?? send.error;
    const busy = send.isPending || preview.isPending;
    const locked = busy || submitted !== undefined;
    return (
        <section
            role="dialog"
            aria-modal="false"
            aria-label="Report a problem"
            className="flex max-w-3xl flex-col gap-3 rounded border bg-background p-4"
        >
            <h2 className="font-semibold">Report a problem with Ralphie</h2>
            <p className="text-sm">
                Collect diagnostics locally, review them, then report the
                problem or ask an agent to fix it. Sharing sends the displayed
                bundle and description to Ralphie's public GitHub repository. A
                background repair also sends them to your chosen harness
                provider.
            </p>
            <label>
                What went wrong? (optional)
                <textarea
                    className="mt-1 block w-full rounded border p-2"
                    maxLength={4000}
                    value={description}
                    disabled={locked}
                    onChange={(event) => {
                        setDescription(event.target.value);
                        setDraft(undefined);
                    }}
                />
            </label>
            <label className="flex items-center gap-2">
                <input
                    type="checkbox"
                    checked={transcripts}
                    disabled={locked}
                    onChange={(event) => {
                        setTranscripts(event.target.checked);
                        setDraft(undefined);
                    }}
                />{" "}
                Include session prompts and transcripts (may contain private
                code)
            </label>
            <p className="text-sm text-muted-foreground">
                Older runs may not contain submitted prompts. Common credentials
                and home paths are redacted automatically. Check the preview
                before sharing. Config files and environment variables are
                excluded.
            </p>
            {submitted === undefined && (
                <button
                    type="button"
                    className={CONTROL_CLASS}
                    disabled={busy}
                    onClick={() => preview.mutate()}
                >
                    {preview.isPending ? "Collecting…" : "Collect and preview"}
                </button>
            )}
            {draft !== undefined && (
                <>
                    <label>
                        Diagnostic preview
                        <textarea
                            aria-label="Diagnostic preview"
                            className="mt-1 block h-56 w-full rounded border p-2 font-mono text-xs"
                            readOnly
                            value={JSON.stringify(
                                {
                                    description: draft.description,
                                    diagnostics: draft.bundle,
                                },
                                null,
                                2,
                            )}
                        />
                    </label>
                    {draft.bundle.truncated && (
                        <p role="status">
                            The bundle was limited in size. Recent diagnostic
                            records are included.
                        </p>
                    )}
                    {submitted === undefined && (
                        <>
                            <label>
                                Repair harness
                                <select
                                    className="ml-2 rounded border p-2"
                                    value={harness}
                                    disabled={send.isPending}
                                    onChange={(event) =>
                                        setHarness(
                                            event.target.value as Harness,
                                        )
                                    }
                                >
                                    <option value="claude">Claude Code</option>
                                    <option value="codex">Codex</option>
                                    <option value="opencode">OpenCode</option>
                                </select>
                            </label>
                            <label>
                                Model (optional)
                                <input
                                    className="ml-2 rounded border p-2"
                                    value={model}
                                    disabled={send.isPending}
                                    placeholder="Harness default"
                                    onChange={(event) =>
                                        setModel(event.target.value)
                                    }
                                />
                            </label>
                            <p className="text-sm">
                                Uses your installed, authenticated CLI. Ralphie
                                fetches its source and creates a fork if needed.{" "}
                                {permissionHint(harness)} Model usage may incur
                                charges. Closing this browser does not stop the
                                job.
                            </p>
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    className={CONTROL_CLASS}
                                    disabled={
                                        send.isPending || preview.isPending
                                    }
                                    onClick={() => send.mutate("report")}
                                >
                                    Report issue
                                </button>
                                <button
                                    type="button"
                                    className={CONTROL_CLASS}
                                    disabled={
                                        send.isPending || preview.isPending
                                    }
                                    onClick={() => send.mutate("fix")}
                                >
                                    Fix in background
                                </button>
                            </div>
                        </>
                    )}
                </>
            )}
            {failure !== null && <p role="alert">{failure.message}</p>}
            {submitted !== undefined && (
                <p role="status">
                    Queued.{" "}
                    <Link className="underline" to="/reports">
                        View Reports &amp; fixes
                    </Link>{" "}
                    for progress and the PR link.
                </p>
            )}
            <button type="button" className={CONTROL_CLASS} onClick={onClose}>
                Close
            </button>
        </section>
    );
};

export const ReportProblem = ({
    runId,
    issue,
}: {
    readonly runId: string;
    readonly issue?: number;
}) => {
    const [open, setOpen] = useState(false);
    return (
        <div className="flex flex-col gap-3">
            <button
                type="button"
                className={CONTROL_CLASS}
                onClick={() => setOpen(!open)}
            >
                Report a problem
            </button>
            {open && (
                <ReportDialog
                    key={`${runId}:${issue ?? "run"}`}
                    runId={runId}
                    {...(issue === undefined ? {} : { issue })}
                    onClose={() => setOpen(false)}
                />
            )}
        </div>
    );
};

export const ReportsPage = () => {
    const query = useQuery({
        queryKey: reportKey,
        queryFn: () =>
            requestJson<{ reports: ProblemReport[] }>("/api/reports"),
        refetchInterval: 3000,
    });
    return (
        <section className="flex flex-col gap-4 p-8">
            <h1 className="text-2xl font-semibold">Reports &amp; fixes</h1>
            <p>
                Background repairs continue while the server is running. If it
                stops, their evidence and issue links are preserved here.
            </p>
            {query.isPending && <p>Loading reports…</p>}
            {query.isError && <p role="alert">{query.error.message}</p>}
            {query.data?.reports.length === 0 && (
                <p>
                    No reports yet. Use “Report a problem” on a live run or in
                    History.
                </p>
            )}
            {query.data?.reports.map((report) => (
                <article
                    className="flex flex-col gap-2 rounded border p-4"
                    key={report.id}
                >
                    <h2 className="font-semibold">
                        {report.bundle.repository} · {report.bundle.runId}
                    </h2>
                    <p>{report.description || "No description supplied"}</p>
                    <p role="status">
                        {report.status}: {report.stage}
                    </p>
                    {report.failure !== undefined && (
                        <p
                            role="alert"
                            className="whitespace-pre-wrap text-destructive"
                        >
                            {report.failure}
                        </p>
                    )}
                    <div className="flex gap-4">
                        <ResultLinks report={report} />
                    </div>
                    <details>
                        <summary>Saved diagnostics</summary>
                        <pre className="max-h-80 overflow-auto whitespace-pre-wrap text-xs">
                            {JSON.stringify(report.bundle, null, 2)}
                        </pre>
                    </details>
                </article>
            ))}
        </section>
    );
};