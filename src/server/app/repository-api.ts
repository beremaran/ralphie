import { intakeFilters } from "../../config/app/intake.ts";
import { readNativeBlockers } from "../../issues/app/native-dependencies.ts";
import { isIssueEligible } from "../../github/domain.ts";
import { toQueuedIssues } from "../../issues/domain/queue.ts";
import {
    discoverRepositories,
    findTracked,
} from "../../config/repositories.ts";
import { parseRepositorySlug } from "../../github/repository.ts";
import { configDocumentName } from "../../config/document-name.ts";
import {
    validateEditorDocument,
    resolveEditorSettings,
    type ConfigEditorDependencies,
    type ConfigValidation,
} from "../../config/app/editor.ts";
import { applyModeline } from "../../config/modeline.ts";
import { serverError } from "./http.ts";
import { errorMessage } from "../../shared/error.ts";
import type {
    GitHubIssuesService,
    GitHubIssueRelationshipService,
    GitHubRepositoryService,
} from "../../github/ports.ts";

export type RepositoryApiDependencies = ConfigEditorDependencies & {
    readonly version: string;
    readonly repositories: GitHubRepositoryService;
    readonly issues: GitHubIssuesService;
    readonly relationships: GitHubIssueRelationshipService;
    /** True while the repository has an active or interrupted run; untracking is refused then. */
    readonly hasUnfinishedRun?: (repository: string) => Promise<boolean>;
};

const documentResponse = (text: string, hash: string, extra: unknown = {}) =>
    Response.json(
        { text, ...(extra as object) },
        { headers: { ETag: `"${hash}"` } },
    );
const textBody = async (request: Request): Promise<string> => {
    const value: unknown = await request.json();
    if (
        value === null ||
        typeof value !== "object" ||
        !("text" in value) ||
        typeof value.text !== "string"
    )
        throw new Error("Provide the configuration text as a string.");
    return value.text;
};

const savePrecondition = (
    request: Request,
    hash: string,
): Response | undefined => {
    const expected = request.headers.get("If-Match");
    if (expected === null)
        return serverError(
            428,
            "precondition_required",
            "Reload the document and send its ETag as If-Match.",
        );
    if (expected !== `"${hash}"`)
        return serverError(
            412,
            "conflict",
            "The document changed. Reload it before saving.",
        );
    return undefined;
};

const saveValidatedDocument = async (
    input: RepositoryApiDependencies,
    file: string,
    text: string,
    hash: string,
    result: ConfigValidation,
): Promise<Response> => {
    const rewritten = applyModeline(text, {
        schema: file === "config" ? "config" : "repository",
        version: input.version,
        addIfMissing: false,
    });
    const saved = await input.store.save(file, rewritten, hash);
    return saved.kind === "conflict"
        ? serverError(
              412,
              "conflict",
              "The document changed. Reload it before saving.",
          )
        : documentResponse(saved.document.text, saved.document.hash, {
              changes: result.changes,
          });
};

const configRequest = async (
    request: Request,
    file: string,
    validate: boolean,
    input: RepositoryApiDependencies,
): Promise<Response> => {
    configDocumentName(file);
    const current = await input.store.read(file);
    if (current === undefined)
        return serverError(
            404,
            "not_found",
            "Configuration document not found.",
        );
    if (request.method === "GET" && !validate)
        return documentResponse(current.text, current.hash);
    if (request.method !== (validate ? "POST" : "PUT"))
        return serverError(
            405,
            "method_not_allowed",
            "Use GET, PUT or POST validate for configuration documents.",
        );
    if (!validate) {
        const conflict = savePrecondition(request, current.hash);
        if (conflict !== undefined) return conflict;
    }
    const text = await textBody(request);
    const result = await validateEditorDocument(input, file, text);
    if (validate) return Response.json(result);
    if (!result.valid)
        return Response.json(
            {
                error: {
                    code: "invalid_config",
                    message: "The configuration is invalid.",
                },
                ...result,
            },
            { status: 422 },
        );
    return saveValidatedDocument(input, file, text, current.hash, result);
};

const repositoryList = async (
    input: RepositoryApiDependencies,
): Promise<Response> => {
    const discovery = discoverRepositories(
        await input.store.listRepositories(),
    );
    const repositories = await Promise.all(
        discovery.tracked.map(async (entry) => {
            const diagnostics: Array<{ file: string; message: string }> = [];
            try {
                await resolveEditorSettings(input, entry.slug);
            } catch (error) {
                diagnostics.push({
                    file: `repos/${entry.slug}`,
                    message: errorMessage(error),
                });
            }
            return {
                repository: entry.slug,
                file: `repos/${entry.slug}`,
                diagnostics,
            };
        }),
    );
    return Response.json({ repositories });
};

const trackRepository = async (
    request: Request,
    input: RepositoryApiDependencies,
): Promise<Response> => {
    const body: unknown = await request.json();
    if (
        body === null ||
        typeof body !== "object" ||
        !("repository" in body) ||
        typeof body.repository !== "string"
    )
        return serverError(
            400,
            "invalid_request",
            "Provide an owner/repository slug.",
        );
    const slug = parseRepositorySlug(
        await input.repositories.resolve(
            parseRepositorySlug(body.repository).slug,
        ),
    ).slug;
    const discovery = discoverRepositories(
        await input.store.listRepositories(),
    );
    if (
        discovery.tracked.some(
            (entry) => entry.slug.toLowerCase() === slug.toLowerCase(),
        )
    )
        return serverError(
            409,
            "already_tracked",
            "That repository is already tracked.",
        );
    const file = `repos/${slug}`;
    const text = applyModeline("", {
        schema: "repository",
        version: input.version,
        addIfMissing: true,
    });
    if (!(await input.store.create(file, text)))
        return serverError(
            409,
            "already_tracked",
            "That repository is already tracked.",
        );
    return Response.json({ repository: slug, file }, { status: 201 });
};

const untrackRepository = async (
    slug: string,
    input: RepositoryApiDependencies,
): Promise<Response> => {
    const discovery = discoverRepositories(
        await input.store.listRepositories(),
    );
    if (
        !discovery.tracked.some(
            (entry) => entry.slug.toLowerCase() === slug.toLowerCase(),
        )
    )
        return serverError(404, "not_found", "Repository is not tracked.");
    if (await input.hasUnfinishedRun?.(slug))
        return serverError(
            409,
            "run_unfinished",
            "The repository has an active or interrupted run. End it before untracking.",
        );
    const entry =
        discovery.tracked.find((entry) => entry.slug === slug) ??
        findTracked(discovery, slug, "repos");
    await input.store.remove(`repos/${entry.slug}`);
    return new Response(null, { status: 204 });
};

type ResolvedSettings = Awaited<
    ReturnType<typeof resolveEditorSettings>
>["settings"];

/** The repository's resolved settings, or the `422` that says why they do not resolve. */
const resolveRepositorySettings = async (
    repository: string,
    input: RepositoryApiDependencies,
): Promise<ResolvedSettings | Response> => {
    try {
        return (await resolveEditorSettings(input, repository)).settings;
    } catch (error) {
        return Response.json(
            {
                error: {
                    code: "invalid_config",
                    message: "The repository configuration is invalid.",
                },
                diagnostics: [
                    {
                        file: `repos/${repository}`,
                        message: errorMessage(error),
                    },
                ],
            },
            { status: 422 },
        );
    }
};

/** The scheduling caps a run of the repository reads now. Makes no GitHub calls. */
const schedulingLimits = async (
    repository: string,
    input: RepositoryApiDependencies,
): Promise<Response> => {
    const settings = await resolveRepositorySettings(repository, input);
    if (settings instanceof Response) return settings;
    return Response.json({
        concurrency: settings.concurrency,
        maxIssuesInFlight: settings.maxIssuesInFlight,
    });
};

const queuePreview = async (
    repository: string,
    input: RepositoryApiDependencies,
): Promise<Response> => {
    const settings = await resolveRepositorySettings(repository, input);
    if (settings instanceof Response) return settings;
    const filters = intakeFilters(settings);
    const discovered = await input.issues.listOpen(repository, filters);
    const issues = await Promise.all(
        toQueuedIssues(discovered)
            .filter(({ issue }) => isIssueEligible(issue, filters))
            .map(async ({ issue }) => {
                const blocked = await readNativeBlockers(
                    input.relationships,
                    repository,
                    issue,
                );
                return {
                    number: issue.number,
                    title: issue.title,
                    url: issue.url,
                    status:
                        blocked.reason === undefined ? "eligible" : "blocked",
                    blockers: blocked.blockers.map(({ number, url }) => ({
                        number,
                        url,
                    })),
                    ...(blocked.reason === undefined
                        ? {}
                        : { reason: blocked.reason }),
                };
            }),
    );
    return Response.json({ issues });
};

const repositoryRequest = async (
    request: Request,
    path: string,
    input: RepositoryApiDependencies,
): Promise<Response | undefined> => {
    if (path === "/api/repositories") {
        if (request.method === "GET") return repositoryList(input);
        if (request.method === "POST") return trackRepository(request, input);
        return serverError(
            405,
            "method_not_allowed",
            "Use GET or POST for repositories.",
        );
    }
    const match =
        /^\/api\/repositories\/([^/]+)\/([^/]+)(\/queue|\/limits)?$/.exec(path);
    if (match === null) return undefined;
    const repository = parseRepositorySlug(
        `${decodeURIComponent(match[1]!)}/${decodeURIComponent(match[2]!)}`,
    ).slug;
    if (match[3] === "/queue" && request.method === "GET")
        return queuePreview(repository, input);
    if (match[3] === "/limits" && request.method === "GET")
        return schedulingLimits(repository, input);
    if (match[3] === undefined && request.method === "DELETE")
        return untrackRepository(repository, input);
    return undefined;
};

/** API routes composed behind the server's authentication and request guard. */
export const makeRepositoryApi =
    (input: RepositoryApiDependencies) =>
    async (request: Request): Promise<Response | undefined> => {
        const path = new URL(request.url).pathname;
        try {
            if (path.startsWith("/api/repositories"))
                return await repositoryRequest(request, path, input);
            if (!path.startsWith("/api/config/")) return undefined;
            const raw = decodeURIComponent(path.slice("/api/config/".length));
            const validate = /^(?:config|repos\/[^/]+\/[^/]+)\/validate$/.test(
                raw,
            );
            return await configRequest(
                request,
                validate ? raw.slice(0, -9) : raw,
                validate,
                input,
            );
        } catch (error) {
            return serverError(400, "invalid_request", errorMessage(error));
        }
    };