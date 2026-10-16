import { requestIsAllowed } from "./guard.ts";
import type { BrowserAssets } from "../ports.ts";

const securityHeaders = (response: Response): Response => {
    response.headers.set(
        "Content-Security-Policy",
        "default-src 'self'; worker-src 'self' blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    );
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
};

export const serverError = (
    status: number,
    code: string,
    message: string,
): Response =>
    Response.json(
        { error: { code, message } },
        { status, headers: { "Cache-Control": "no-store" } },
    );

/** API responses are never cached; the live stream's socket is kept open for its lifetime. */
const apiResponse = async (
    request: Request,
    url: URL,
    input: {
        readonly api?: (request: Request) => Promise<Response | undefined>;
        readonly keepStreamOpen?: (request: Request) => void;
    },
): Promise<Response> => {
    if (url.pathname === "/api/stream") input.keepStreamOpen?.(request);
    const response =
        (await input.api?.(request)) ??
        serverError(404, "not_found", "Unknown API endpoint.");
    response.headers.set("Cache-Control", "no-store");
    return response;
};

/** Request-to-response boundary shared by the socket adapter and offline tests. */
export const makeServerHandler = (input: {
    readonly port: number;
    readonly token: string;
    readonly assets: BrowserAssets;
    readonly api?: (request: Request) => Promise<Response | undefined>;
    /** Called for each authenticated stream request, so its socket can stay open. */
    readonly keepStreamOpen?: (request: Request) => void;
}): ((request: Request) => Promise<Response>) => {
    const route = async (request: Request): Promise<Response> => {
        if (!requestIsAllowed(request, input.port))
            return serverError(
                403,
                "forbidden",
                "Request rejected by the local server guard.",
            );
        const url = new URL(request.url);
        const authentication = authenticate(
            request,
            url,
            input.port,
            input.token,
        );
        if (authentication !== undefined) return authentication;
        if (url.pathname === "/api" || url.pathname.startsWith("/api/"))
            return apiResponse(request, url, input);
        if (request.method !== "GET")
            return serverError(
                405,
                "method_not_allowed",
                "Use GET for browser assets.",
            );
        return browserResponse(url, input.assets);
    };
    return async (request) => {
        try {
            return securityHeaders(await route(request));
        } catch {
            return securityHeaders(
                serverError(
                    500,
                    "internal_error",
                    "The server could not complete the request.",
                ),
            );
        }
    };
};
const authenticate = (
    request: Request,
    url: URL,
    port: number,
    token: string,
): Response | undefined => {
    const cookie =
        request.headers
            .get("Cookie")
            ?.split(";")
            .map((part) => part.trim())
            .includes(`ralphie_${port}=${token}`) ?? false;
    if (request.method === "GET" && url.searchParams.get("token") === token) {
        url.searchParams.delete("token");
        return new Response(null, {
            status: 303,
            headers: {
                Location: `${url.pathname}${url.search}`,
                "Set-Cookie": `ralphie_${port}=${token}; HttpOnly; SameSite=Strict; Path=/`,
                "Cache-Control": "no-store",
            },
        });
    }
    if (!cookie)
        return new Response(
            "<!doctype html><title>Ralphie authentication required</title><p>Open the launch URL printed in the terminal to connect to Ralphie.</p>",
            {
                status: 401,
                headers: {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                },
            },
        );
    return undefined;
};

const browserResponse = async (
    url: URL,
    assets: BrowserAssets,
): Promise<Response> => {
    const path = url.pathname.split("/").at(-1)?.includes(".")
        ? url.pathname
        : "/index.html";
    const asset = await assets.read(path);
    if (asset === undefined)
        return serverError(404, "not_found", "Asset not found.");
    asset.headers.set(
        "Cache-Control",
        path === "/index.html"
            ? "no-store"
            : /-[a-z0-9]{8,}\./i.test(path)
              ? "public, max-age=31536000, immutable"
              : "no-cache",
    );
    return asset;
};