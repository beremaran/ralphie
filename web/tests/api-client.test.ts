import { afterEach, expect, test } from "bun:test";
import { ApiError, requestJson } from "../src/api/client.ts";

type Handler = (request: Request) => Response | Promise<Response>;

const originalFetch = globalThis.fetch;
const stubServer = (handler: Handler): void => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        handler(
            new Request(new URL(String(input), "http://localhost/"), init),
        )) as typeof fetch;
};

afterEach(() => {
    globalThis.fetch = originalFetch;
});

test("returns the parsed JSON body and asks for JSON", async () => {
    const seen: { accept?: string | null } = {};
    stubServer((request) => {
        seen.accept = request.headers.get("Accept");
        return Response.json({ repositories: [] });
    });
    expect(
        await requestJson<{ repositories: unknown[] }>("/api/repositories"),
    ).toEqual({ repositories: [] });
    expect(seen.accept).toBe("application/json");
});

test("turns the server error envelope into an ApiError", async () => {
    stubServer(() =>
        Response.json(
            { error: { code: "not_found", message: "Unknown API endpoint." } },
            { status: 404 },
        ),
    );
    const error = await requestJson("/api/nope").catch(
        (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
        status: 404,
        code: "not_found",
        message: "Unknown API endpoint.",
    });
});

test("reports an unauthorized response so the shell can show the launch URL view", async () => {
    stubServer(() => new Response("<!doctype html>", { status: 401 }));
    const error = await requestJson("/api/repositories").catch(
        (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, code: "http_error" });
});

test("falls back to the status text when an error body is not the envelope", async () => {
    stubServer(
        () => new Response("boom", { status: 500, statusText: "Server Broke" }),
    );
    const error = await requestJson("/api/repositories").catch(
        (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
        status: 500,
        code: "http_error",
        message: "Server Broke",
    });
});

test("resolves a 204 response without a body", async () => {
    stubServer(() => new Response(null, { status: 204 }));
    expect(
        await requestJson("/api/repositories/a/b", { method: "DELETE" }),
    ).toBeUndefined();
});