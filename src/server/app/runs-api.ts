import { parseRepositorySlug } from "../../github/repository.ts";
import type { Clock, RunControlCommand } from "../../run/ports.ts";
import type {
    RunDetailResponse,
    RunEventSource,
    RunEventsPage,
    RunListEntry,
    RunResponse,
    RunsListResponse,
    RunView,
} from "../ports.ts";
import { summarizeRun } from "./run-summary.ts";
import type { ServerChangeHub } from "./changes.ts";
import { serverError } from "./http.ts";
import { RunApiError, type RunManager } from "./runs.ts";
import { makeRunStream } from "./stream.ts";
import { readEventLines } from "./sse.ts";

export type RunsApiDependencies = {
    readonly runs: RunManager;
    readonly events: RunEventSource;
    readonly changes: ServerChangeHub;
    readonly clock: Clock;
};

const DEFAULT_PAGE = 500;
const MAX_PAGE = 1000;
const RUN_ID = /^[a-zA-Z0-9_-]+$/;
const COMMANDS: ReadonlyArray<string> = ["pause", "resume", "stop", "end"];

const json = (value: unknown, status = 200): Response =>
    Response.json(value, { status });

const badRequest = (message: string): RunApiError =>
    new RunApiError(400, "invalid_request", message);

const methodNotAllowed = (message: string): Response =>
    serverError(405, "method_not_allowed", message);

const repositoryOf = (value: string): string => {
    try {
        return parseRepositorySlug(value).slug;
    } catch {
        throw badRequest("Provide an owner/repository slug.");
    }
};

const isCommand = (value: string): value is RunControlCommand =>
    COMMANDS.includes(value);

const pageParam = (
    url: URL,
    name: string,
    fallback: number,
    max: number,
): number => {
    const raw = url.searchParams.get(name);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0 || value > max)
        throw badRequest(`${name} must be an integer from 0 to ${max}.`);
    return value;
};

const eventsPage = async (
    url: URL,
    runId: string,
    deps: RunsApiDependencies,
): Promise<RunEventsPage> => {
    const found = await deps.runs.locate(runId);
    if (found === undefined)
        throw new RunApiError(404, "not_found", `Run ${runId} not found.`);
    const from = pageParam(url, "from", 0, Number.MAX_SAFE_INTEGER);
    const limit = pageParam(url, "limit", DEFAULT_PAGE, MAX_PAGE);
    const text = await deps.events.read(found.repository, runId);
    const page = readEventLines(text ?? "", from);
    return {
        from,
        next: Math.max(from, Math.min(from + limit, page.lineCount)),
        events: page.records.filter(({ index }) => index < from + limit),
    };
};

const runList = async (
    request: Request,
    url: URL,
    deps: RunsApiDependencies,
) => {
    if (request.method !== "GET")
        return methodNotAllowed("Use GET for the run list.");
    const repository = url.searchParams.get("repository");
    if (repository === null)
        throw badRequest("Provide ?repository=owner/repository.");
    const slug = repositoryOf(repository);
    const body: RunsListResponse = {
        runs: await Promise.all(
            (await deps.runs.list(slug)).map(
                async (run): Promise<RunListEntry> =>
                    run.status === "complete"
                        ? { ...run, summary: await summaryOf(slug, run, deps) }
                        : run,
            ),
        ),
    };
    return json(body);
};

const summaryOf = async (
    repository: string,
    run: RunView,
    deps: RunsApiDependencies,
) =>
    summarizeRun(
        await deps.runs.saved(repository, run.runId),
        await deps.events.read(repository, run.runId),
    );

const runStart = async (
    request: Request,
    repository: string,
    deps: RunsApiDependencies,
) => {
    if (request.method !== "POST")
        return methodNotAllowed("Use POST to start a run.");
    const body: RunResponse = {
        run: await deps.runs.start(repositoryOf(repository)),
    };
    return json(body, 201);
};

const runAction = async (
    request: Request,
    url: URL,
    runId: string,
    action: string | undefined,
    deps: RunsApiDependencies,
): Promise<Response> => {
    if (action === undefined) {
        if (request.method === "GET") {
            const body: RunDetailResponse = {
                run: await deps.runs.detail(runId),
            };
            return json(body);
        }
        if (request.method !== "DELETE")
            return methodNotAllowed("Use GET or DELETE for a run.");
        await deps.runs.remove(runId);
        return new Response(null, { status: 204 });
    }
    if (action === "events") {
        if (request.method !== "GET")
            return methodNotAllowed("Use GET for run events.");
        return json(await eventsPage(url, runId, deps));
    }
    if (request.method !== "POST")
        return methodNotAllowed("Use POST for run controls.");
    if (!isCommand(action))
        return serverError(404, "not_found", "Unknown run action.");
    const body: RunResponse = { run: await deps.runs.command(runId, action) };
    return json(body);
};

const streamRoute = async (
    request: Request,
    url: URL,
    deps: RunsApiDependencies,
) => {
    if (request.method !== "GET")
        return methodNotAllowed("Use GET for the stream.");
    const runId = url.searchParams.get("run");
    let run: { repository: string; runId: string } | undefined;
    if (runId !== null) {
        if (!RUN_ID.test(runId)) throw badRequest("Provide a run id.");
        const found = await deps.runs.locate(runId);
        if (found === undefined)
            throw new RunApiError(404, "not_found", `Run ${runId} not found.`);
        run = { repository: found.repository, runId };
    }
    const body = makeRunStream({
        run,
        lastEventId: request.headers.get("Last-Event-ID"),
        events: deps.events,
        changes: deps.changes,
        initial: () => deps.runs.initialChanges(),
        clock: deps.clock,
        signal: request.signal,
    });
    return new Response(body, {
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
};

const route = async (
    request: Request,
    url: URL,
    deps: RunsApiDependencies,
): Promise<Response | undefined> => {
    const path = url.pathname;
    if (path === "/api/runs") return runList(request, url, deps);
    if (path === "/api/stream") return streamRoute(request, url, deps);
    const start = /^\/api\/repositories\/([^/]+)\/([^/]+)\/runs$/.exec(path);
    if (start !== null)
        return runStart(
            request,
            `${decodeURIComponent(start[1]!)}/${decodeURIComponent(start[2]!)}`,
            deps,
        );
    const run = /^\/api\/runs\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (run === null) return undefined;
    return runAction(request, url, decodeURIComponent(run[1]!), run[2], deps);
};

/** Run and stream routes; the composed server runs these behind its guard and authentication. */
export const makeRunsApi =
    (deps: RunsApiDependencies) =>
    async (request: Request): Promise<Response | undefined> => {
        const url = new URL(request.url);
        try {
            return await route(request, url, deps);
        } catch (error) {
            if (error instanceof RunApiError)
                return serverError(error.status, error.code, error.message);
            throw error;
        }
    };