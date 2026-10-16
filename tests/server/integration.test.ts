import { expect, test } from "bun:test";
import { startHttpServer } from "../../src/server/adapters/http.ts";

test("the built UI is served through the real server's token, cookie and asset routes", async () => {
    await Bun.$`bun run scripts/build.ts`
        .cwd(new URL("../../", import.meta.url).pathname)
        .quiet();
    const server = startHttpServer({
        host: "127.0.0.1",
        port: 0,
        token: "integration-token",
    });
    try {
        const redirect = await fetch(`${server.url}?token=integration-token`, {
            redirect: "manual",
        });
        expect(redirect.status).toBe(303);
        const cookie = redirect.headers.get("Set-Cookie")!.split(";")[0]!;
        const pageUrl = `${server.url}repos/acme/project/history/run-1`;
        const response = await fetch(pageUrl, {
            headers: { Cookie: cookie },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.get("Content-Security-Policy")).toContain(
            "frame-ancestors 'none'",
        );
        const html = await response.text();
        const script = html.match(/src="([^\"]+\.js)"/)![1]!;
        const asset = await fetch(new URL(script, pageUrl), {
            headers: { Cookie: cookie },
        });
        expect(asset.status).toBe(200);
        expect(asset.headers.get("Cache-Control")).toContain("immutable");
        for (const match of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
            const linked = await fetch(new URL(match[1]!, pageUrl), {
                headers: { Cookie: cookie },
            });
            expect(linked.status).toBe(200);
        }
        const unknown = await fetch(`${server.url}api/unknown`, {
            headers: { Cookie: cookie },
        });
        expect(unknown.status).toBe(404);
        expect(await unknown.json()).toEqual({
            error: { code: "not_found", message: "Unknown API endpoint." },
        });
        for (const path of ["%2e%2e%2fpackage.json", "missing.js"]) {
            const missing = await fetch(`${server.url}${path}`, {
                headers: { Cookie: cookie },
            });
            expect(missing.status).toBe(404);
        }
        expect(() =>
            startHttpServer({
                host: "127.0.0.1",
                port: server.port,
                token: "other",
            }),
        ).toThrow("--port");
        const oversized = await fetch(`${server.url}api/unknown`, {
            method: "POST",
            headers: {
                Cookie: cookie,
                Origin: new URL(server.url).origin,
                "Content-Type": "application/json",
            },
            body: "x".repeat(1024 * 1024 + 1),
        });
        expect(oversized.status).toBe(413);
        const unauthorized = await fetch(server.url);
        expect(unauthorized.status).toBe(401);
        expect(await unauthorized.text()).not.toContain("integration-token");
    } finally {
        await server.stop();
    }
});