// Side-effect import: installs a happy-dom window before any DOM library loads.
import "./dom.ts";
import { afterEach } from "bun:test";

type Handler = (request: Request) => Response | Promise<Response>;

const originalFetch = globalThis.fetch;

/** Replaces the browser's fetch for one test; `/api` is the only boundary the UI talks through. */
export const stubApi = (handler: Handler): void => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        handler(
            new Request(new URL(String(input), "http://localhost/"), init),
        )) as typeof fetch;
};

export const repositoryList = (
    repositories: ReadonlyArray<{ repository: string; invalid?: boolean }>,
) =>
    repositories.map(({ repository, invalid }) => ({
        repository,
        file: `repos/${repository}`,
        diagnostics:
            invalid === true
                ? [{ file: `repos/${repository}`, message: "bad" }]
                : [],
    }));

afterEach(() => {
    globalThis.fetch = originalFetch;
});