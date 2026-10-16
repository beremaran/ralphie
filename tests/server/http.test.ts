import { describe, expect, test } from "bun:test";
import { makeServerHandler } from "../../src/server/app/http.ts";

const token = "launch-secret";
const handler = makeServerHandler({
    port: 7337,
    token,
    assets: {
        read: async (path) =>
            path === "/index.html"
                ? new Response("<html>Ralphie</html>", {
                      headers: { "Content-Type": "text/html" },
                  })
                : undefined,
    },
});
const request = (
    path = "/",
    headers: Record<string, string> = {},
    method = "GET",
) =>
    new Request(`http://localhost:7337${path}`, {
        method,
        headers: { Host: "localhost:7337", ...headers },
    });

describe("local server request boundary", () => {
    test("exchanges the launch token for a session cookie and removes it from the URL", async () => {
        const response = await handler(request("/?token=launch-secret"));
        expect(response.status).toBe(303);
        expect(response.headers.get("Location")).toBe("/");
        expect(response.headers.get("Set-Cookie")).toBe(
            "ralphie_7337=launch-secret; HttpOnly; SameSite=Strict; Path=/",
        );
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        const page = await handler(
            request("/repositories/acme", { Cookie: `ralphie_7337=${token}` }),
        );
        expect(await page.text()).toBe("<html>Ralphie</html>");
    });
});

test("rejects hostile hosts, origins, cross-site fetches and mutations without JSON", async () => {
    const cases: Array<[Record<string, string>, string]> = [
        [{ Host: "attacker.example:7337" }, "GET"],
        [{ Host: "localhost:1234" }, "GET"],
        [{ Origin: "http://attacker.example" }, "GET"],
        [{ Origin: "null" }, "GET"],
        [{ "Sec-Fetch-Site": "cross-site" }, "GET"],
        [{ "Sec-Fetch-Site": "same-site" }, "GET"],
        [{ "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "cors" }, "GET"],
        [{}, "POST"],
        [{ Origin: "http://localhost:7337" }, "POST"],
        [
            { Origin: "http://localhost:7337", "Content-Type": "text/plain" },
            "POST",
        ],
    ];
    for (const [headers, method] of cases) {
        const response = await handler(
            request("/?token=launch-secret", headers, method),
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
        expect(await response.json()).toMatchObject({
            error: { code: "forbidden" },
        });
    }
    const allowed = await handler(
        request(
            "/api/unknown",
            {
                Cookie: `ralphie_7337=${token}`,
                Origin: "http://localhost:7337",
                "Content-Type": "application/json; charset=utf-8",
                "Sec-Fetch-Site": "same-origin",
            },
            "POST",
        ),
    );
    expect(allowed.status).toBe(404);
});
test("stale cookies cannot access assets or API and IP literal navigation works", async () => {
    const stale = await handler(
        request("/index.html", { Cookie: "ralphie_7337=old-token" }),
    );
    expect(stale.status).toBe(401);
    expect(await stale.text()).toContain("printed in the terminal");
    for (const host of ["127.0.0.1:7337", "[::1]:7337", "192.168.1.2:7337"]) {
        const response = await handler(
            request("/?token=launch-secret", {
                Host: host,
                "Sec-Fetch-Site": "none",
                "Sec-Fetch-Mode": "navigate",
                "Sec-Fetch-Dest": "document",
            }),
        );
        expect(response.status).toBe(303);
    }
});