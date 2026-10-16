import { z } from "zod";
import type { ProblemReports } from "../../reports/app/reports.ts";
import { collectDiagnostics } from "../../reports/app/diagnostics.ts";
import type { RunEventSource } from "../ports.ts";
import type { RunManager } from "./runs.ts";
import { serverError } from "./http.ts";

const previewSchema = z.object({
    runId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    issue: z.number().int().positive().optional(),
    description: z.string().max(4000).default(""),
    includeTranscripts: z.boolean().default(false),
});
const actionSchema = z.object({
    action: z.enum(["report", "fix"]),
    harness: z.enum(["claude", "codex", "opencode"]).optional(),
    model: z.string().trim().min(1).max(200).optional(),
});
type Dependencies = {
    readonly reports: ProblemReports;
    readonly runs: Pick<RunManager, "detail" | "locate" | "saved">;
    readonly events: RunEventSource;
    readonly version: string;
    readonly commit: string;
};
const preview = async (
    request: Request,
    deps: Dependencies,
): Promise<Response> => {
    const parsed = previewSchema.safeParse(await request.json());
    if (!parsed.success)
        return serverError(
            400,
            "invalid_request",
            "Provide a run and optional description, issue and transcript preference.",
        );
    const input = parsed.data;
    const found = await deps.runs.locate(input.runId);
    if (found === undefined)
        return serverError(404, "not_found", "Run not found.");
    const saved = await deps.runs.saved(found.repository, input.runId);
    const assignments =
        saved.kind === "readable"
            ? Object.fromEntries(
                  Object.entries(saved.state.roles).map(
                      ([role, assignment]) => [
                          role,
                          {
                              harness: assignment.harness,
                              ...(assignment.model === undefined
                                  ? {}
                                  : { model: assignment.model }),
                              ...(assignment.effort === undefined
                                  ? {}
                                  : { effort: assignment.effort }),
                          },
                      ],
                  ),
              )
            : undefined;
    const bundle = collectDiagnostics({
        ...input,
        ...(assignments === undefined ? {} : { assignments }),
        repository: found.repository,
        version: deps.version,
        commit: deps.commit,
        summary: await deps.runs.detail(input.runId),
        text: (await deps.events.read(found.repository, input.runId)) ?? "",
    });
    return Response.json(
        {
            report: await deps.reports.draft(bundle, input.description),
        },
        { status: 201 },
    );
};
const reportAction = async (
    request: Request,
    id: string,
    deps: Dependencies,
): Promise<Response> => {
    const report = await deps.reports.read(id);
    if (report === undefined)
        return serverError(404, "not_found", "Report not found.");
    if (request.method === "GET") return Response.json({ report });
    if (request.method !== "POST")
        return serverError(405, "method_not_allowed", "Use GET or POST.");
    const parsed = actionSchema.safeParse(await request.json());
    if (
        !parsed.success ||
        (parsed.data.action === "fix" && parsed.data.harness === undefined)
    )
        return serverError(
            400,
            "invalid_request",
            "Choose report or fix, with a harness for a fix.",
        );
    return Response.json(
        { report: await deps.reports.start(report.id, parsed.data) },
        { status: 202 },
    );
};
const route = async (
    request: Request,
    path: string,
    deps: Dependencies,
): Promise<Response> => {
    if (path === "/api/reports")
        return request.method === "GET"
            ? Response.json({ reports: await deps.reports.list() })
            : serverError(
                  405,
                  "method_not_allowed",
                  "Use GET for the report list.",
              );
    if (path === "/api/reports/preview")
        return request.method === "POST"
            ? preview(request, deps)
            : serverError(
                  405,
                  "method_not_allowed",
                  "Use POST to collect diagnostics.",
              );
    const id = /^\/api\/reports\/([a-zA-Z0-9_-]+)$/.exec(path)?.[1];
    return id === undefined
        ? serverError(404, "not_found", "Report not found.")
        : reportAction(request, id, deps);
};
export const makeReportsApi =
    (deps: Dependencies) =>
    async (request: Request): Promise<Response | undefined> => {
        const path = new URL(request.url).pathname;
        if (path !== "/api/reports" && !path.startsWith("/api/reports/"))
            return undefined;
        try {
            return await route(request, path, deps);
        } catch {
            return serverError(
                400,
                "invalid_request",
                "Could not prepare this report. Check its inputs and saved run data.",
            );
        }
    };