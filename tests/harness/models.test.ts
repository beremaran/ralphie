import { describe, expect, test } from "bun:test";
import { makeHarnessModelCatalog } from "../../src/harness/adapters/models.ts";
import { makeHarnessProbe } from "../../src/harness/adapters/probe.ts";
import { listHarnessModels } from "../../src/harness/app/models.ts";
import { HARNESS_NAMES, type HarnessModel } from "../../src/harness/ports.ts";
import {
    CommandAbortedError,
    CommandTimeoutError,
    type CommandRunnerService,
} from "../../src/process/ports.ts";
import { makeScriptedRunner } from "./scripted-runner.ts";

const metadataRunner = (responses: ReadonlyArray<unknown>) => {
    const requests: Record<string, unknown>[] = [];
    const runner: CommandRunnerService = {
        run: async (_command, _args, options) => {
            options?.onStdinReady?.((text) => {
                requests.push(JSON.parse(text));
            });
            for (const response of responses)
                options?.onStdoutLine?.(JSON.stringify(response));
            if (options?.signal?.aborted)
                throw new CommandAbortedError({ command: "metadata" });
            return { exitCode: 0, stdout: "", stderr: "" };
        },
    };
    return { runner, requests };
};

const claudeResponse = (models: unknown) => ({
    type: "control_response",
    response: {
        subtype: "success",
        request_id: "ralphie-models",
        response: { models },
    },
});

describe("harness model discovery", () => {
    test("cancels installation checks through the process port", async () => {
        const stop = new AbortController();
        const runner: CommandRunnerService = {
            run: async (_command, _args, options) => {
                expect(options?.signal).toBe(stop.signal);
                stop.abort(new Error("cancelled installation check"));
                throw new CommandAbortedError({ command: "version" });
            },
        };
        const probe = makeHarnessProbe({ runner, adapters: {} });
        await expect(
            listHarnessModels(
                probe,
                makeHarnessModelCatalog(runner),
                stop.signal,
            ),
        ).rejects.toThrow("cancelled installation check");
    });

    test("reads Claude aliases from initialization without submitting a prompt", async () => {
        const { runner, requests } = metadataRunner([
            { type: "unrelated" },
            claudeResponse([
                { value: "sonnet", displayName: "Sonnet" },
                { value: "opus", displayName: "Opus" },
            ]),
        ]);
        expect(await makeHarnessModelCatalog(runner).list("claude")).toEqual([
            { id: "opus", name: "Opus" },
            { id: "sonnet", name: "Sonnet" },
        ]);
        expect(requests).toEqual([
            {
                type: "control_request",
                request_id: "ralphie-models",
                request: { subtype: "initialize" },
            },
        ]);
    });

    test("completes the Codex handshake and follows every model page", async () => {
        const { runner, requests } = metadataRunner([
            { id: 0, result: {} },
            { method: "notification" },
            {
                id: 1,
                result: {
                    data: [{ model: "second", displayName: "Second" }],
                    nextCursor: "page-2",
                },
            },
            {
                id: 1,
                result: {
                    data: [
                        { model: "first" },
                        { model: "second", displayName: "Second" },
                    ],
                    nextCursor: null,
                },
            },
        ]);
        expect(await makeHarnessModelCatalog(runner).list("codex")).toEqual([
            { id: "first" },
            { id: "second", name: "Second" },
        ]);
        expect(requests.map((request) => request.method)).toEqual([
            "initialize",
            "initialized",
            "model/list",
            "model/list",
        ]);
        expect(requests[3]?.params).toEqual({ limit: 100, cursor: "page-2" });
    });

    test("rejects a repeated Codex cursor instead of silently truncating", async () => {
        const page = { id: 1, result: { data: [], nextCursor: "same" } };
        const { runner } = metadataRunner([{ id: 0, result: {} }, page, page]);
        await expect(
            makeHarnessModelCatalog(runner).list("codex"),
        ).rejects.toThrow("repeated");
    });

    test("reports protocol errors and malformed metadata", async () => {
        for (const [name, response, message] of [
            [
                "claude",
                {
                    type: "control_response",
                    response: {
                        request_id: "ralphie-models",
                        subtype: "error",
                        error: "Sign in",
                    },
                },
                "Sign in",
            ],
            ["codex", { id: 0, error: { message: "Sign in" } }, "Sign in"],
            ["claude", claudeResponse(undefined), "model list"],
            ["claude", claudeResponse([{ value: "" }]), "identifier"],
        ] as const) {
            const { runner } = metadataRunner([response]);
            await expect(
                makeHarnessModelCatalog(runner).list(name),
            ).rejects.toThrow(message);
        }
    });

    test("parses pi provider/model IDs and OpenCode IDs, sorting and deduplicating", async () => {
        const { runner, invocations } = makeScriptedRunner([
            {
                stdout: "provider model context max-out thinking images\nanthropic sonnet 200K 64K yes yes\nopenai gpt-test 128K 32K yes no\n",
            },
            { stdout: "openai/gpt-test\nanthropic/sonnet\nopenai/gpt-test\n" },
        ]);
        const catalog = makeHarnessModelCatalog(runner);
        const expected: HarnessModel[] = [
            { id: "anthropic/sonnet" },
            { id: "openai/gpt-test" },
        ];
        expect(await catalog.list("pi")).toEqual(expected);
        expect(await catalog.list("opencode")).toEqual(expected);
        expect(invocations.map(({ args }) => args)).toEqual([
            ["--list-models"],
            ["models"],
        ]);
        expect(
            invocations.every(
                ({ options }) =>
                    options.timeoutMs === 15_000 && options.processGroup,
            ),
        ).toBe(true);
    });

    test("rejects failed listing commands and unexpected text", async () => {
        for (const script of [
            { stdout: "", stderr: "Login required", exitCode: 1 },
            { stdout: "unexpected" },
        ]) {
            const { runner } = makeScriptedRunner([script]);
            await expect(
                makeHarnessModelCatalog(runner).list("opencode"),
            ).rejects.toThrow();
        }
    });

    test("keeps deadlines and caller cancellation distinct from metadata completion", async () => {
        const { runner } = makeScriptedRunner([
            {
                throws: new CommandTimeoutError({
                    command: "codex",
                    timeoutMs: 15_000,
                }),
            },
        ]);
        await expect(
            makeHarnessModelCatalog(runner).list("codex"),
        ).rejects.toBeInstanceOf(CommandTimeoutError);
        const stop = new AbortController();
        const fake = metadataRunner([claudeResponse([])]);
        stop.abort(new Error("cancelled"));
        await expect(
            makeHarnessModelCatalog(fake.runner).list("claude", stop.signal),
        ).rejects.toThrow("cancelled");
    });

    test("retains working harnesses when another is missing or fails", async () => {
        const queried: string[] = [];
        const listings = await listHarnessModels(
            {
                installed: async (name) =>
                    name === "pi"
                        ? { ok: false, message: "not installed" }
                        : { ok: true },
            },
            {
                list: async (name) => {
                    queried.push(name);
                    if (name === "codex") throw new Error("Login required");
                    return [{ id: `${name}-model` }];
                },
            },
        );
        expect(listings.map((listing) => listing.harness)).toEqual([
            ...HARNESS_NAMES,
        ]);
        expect(listings.map((listing) => listing.status)).toEqual([
            "available",
            "error",
            "unavailable",
            "available",
        ]);
        expect(queried).not.toContain("pi");
        expect(listings[1]?.message).toBe("Login required");
    });
});