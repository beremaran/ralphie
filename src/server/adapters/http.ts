import { realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { makeServerHandler, serverError } from "../app/http.ts";
import type { BrowserAssets, RunningServer, ServerOptions } from "../ports.ts";

// Source executions and the distributed CLI both resolve assets beside the bundle.
const UI_DIRECTORY = resolve(
    import.meta.dir,
    import.meta.dir.endsWith("/src/server/adapters")
        ? "../../../dist/ui"
        : "ui",
);

const browserAssets: BrowserAssets = {
    read: async (path) => {
        try {
            const decoded = decodeURIComponent(path);
            if (
                decoded.includes("\\") ||
                decoded.includes("\0") ||
                decoded.split("/").includes("..")
            )
                return undefined;
            const root = await realpath(UI_DIRECTORY);
            const file = await realpath(resolve(root, `.${decoded}`));
            if (
                !file.startsWith(`${root}${sep}`) ||
                !(await stat(file)).isFile()
            )
                return undefined;
            return new Response(Bun.file(file));
        } catch {
            return undefined;
        }
    },
};

/** Bind first; the command acquires the run-history lock only after this succeeds. */
export const startHttpServer = (options: ServerOptions): RunningServer => {
    let handler: ReturnType<typeof makeServerHandler>;
    let server: ReturnType<typeof Bun.serve>;
    try {
        server = Bun.serve({
            hostname: options.host,
            port: options.port,
            maxRequestBodySize: 1024 * 1024,
            fetch: (request) => handler(request),
            error: () =>
                serverError(
                    500,
                    "internal_error",
                    "The server could not complete the request.",
                ),
        });
    } catch (cause) {
        throw new Error(
            `Could not bind Ralphie to ${options.host}:${options.port}. The port may be busy; choose another with --port.`,
            { cause },
        );
    }
    const port = server.port;
    if (port === undefined) throw new Error("Server has no TCP port.");
    handler = makeServerHandler({
        port,
        token: options.token,
        assets: browserAssets,
        ...(options.api === undefined ? {} : { api: options.api }),
        // The live stream is idle between records; Bun must not time it out.
        keepStreamOpen: (request) => {
            server.timeout(request, 0);
        },
    });
    const host =
        options.host.includes(":") && !options.host.startsWith("[")
            ? `[${options.host}]`
            : options.host;
    return {
        url: `http://${host}:${port}/`,
        port,
        stop: async () => {
            await server.stop(true);
        },
    };
};