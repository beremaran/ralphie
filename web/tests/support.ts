// Side-effect import: installs a happy-dom window before any DOM library loads.
import "./dom.ts";
import { afterEach } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory } from "@tanstack/react-router";
import { act, render } from "@testing-library/react";
import { createElement } from "react";
import type { EventSourceLike } from "../src/api/stream.ts";
import { App } from "../src/app/app.tsx";
import { createAppRouter } from "../src/app/router.tsx";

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

/** The app at `path` on a fresh query client and memory router; `router` inspects the location. */
export const renderAt = (path: string) => {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: [path] }),
        queryClient,
    });
    const view = render(createElement(App, { router, queryClient }));
    return { ...view, router };
};

/** The event-source stand-in `openLiveStream` connects to, for stream and live-UI tests. */
export class FakeSource implements EventSourceLike {
    /** Every source constructed since the last `FakeSource.opened = []`, in order. */
    static opened: FakeSource[] = [];
    readyState = 1;
    closed = false;
    readonly listeners = new Map<
        string,
        Array<(event: MessageEvent) => void>
    >();

    constructor(readonly url: string) {
        FakeSource.opened.push(this);
    }

    addEventListener(type: string, listener: (event: MessageEvent) => void) {
        this.listeners.set(type, [
            ...(this.listeners.get(type) ?? []),
            listener,
        ]);
    }

    close() {
        this.closed = true;
        this.readyState = 2;
    }

    /** Dispatches a stream event inside `act`, so React output updates before the next assertion. */
    emit(type: string, data?: unknown, lastEventId = "") {
        const event = {
            data: data === undefined ? "" : JSON.stringify(data),
            lastEventId,
        } as MessageEvent;
        act(() => {
            for (const listener of this.listeners.get(type) ?? [])
                listener(event);
        });
    }
}

afterEach(() => {
    globalThis.fetch = originalFetch;
});