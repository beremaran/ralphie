import { afterEach, expect, test } from "bun:test";
const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});
const stubServer = (handler: (request: Request) => Promise<Response>): void => {
    globalThis.fetch = (async (
        input: Parameters<typeof fetch>[0],
        init?: RequestInit,
    ) =>
        handler(
            new Request(new URL(String(input), "http://localhost/").href, init),
        )) as typeof fetch;
};

test("bodyless run controls and deletion pass the real local server guard", async () => {
    const { makeServerHandler } = await import("../../src/server/app/http.ts");
    const { startRun, controlRun, deleteRun } = await import(
        "../../web/src/api/runs.ts"
    );
    const { untrackRepository } = await import(
        "../../web/src/api/repositories.ts"
    );
    const seen: string[] = [];
    const handler = makeServerHandler({
        port: 80,
        token: "test-token",
        assets: { read: async () => undefined },
        api: async (request) => {
            seen.push(`${request.method} ${new URL(request.url).pathname}`);
            return request.method === "DELETE"
                ? new Response(null, { status: 204 })
                : Response.json({ run: { runId: "run-1" } });
        },
    });
    stubServer((request) => {
        // These headers are added by the browser, not by the API client.
        request.headers.set("Host", "localhost");
        request.headers.set("Origin", "http://localhost");
        request.headers.set("Sec-Fetch-Site", "same-origin");
        request.headers.set("Cookie", "ralphie_80=test-token");
        return handler(request);
    });
    await startRun("acme/project");
    for (const command of ["pause", "resume", "stop", "end"] as const)
        await controlRun("run-1", command);
    await deleteRun("run-1");
    await untrackRepository("acme/project");
    expect(seen).toEqual([
        "POST /api/repositories/acme/project/runs",
        "POST /api/runs/run-1/pause",
        "POST /api/runs/run-1/resume",
        "POST /api/runs/run-1/stop",
        "POST /api/runs/run-1/end",
        "DELETE /api/runs/run-1",
        "DELETE /api/repositories/acme/project",
    ]);
});