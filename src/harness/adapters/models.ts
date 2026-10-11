import {
    CommandAbortedError,
    type CommandRunnerService,
} from "../../process/ports.ts";
import type { HarnessModel, HarnessModelCatalog } from "../ports.ts";
import {
    asRecord,
    asString,
    parseLine,
    type JsonRecord,
} from "./json-record.ts";
import { PROBE_TIMEOUT_MS } from "./probe.ts";

const normalizeModels = (
    models: ReadonlyArray<HarnessModel>,
): ReadonlyArray<HarnessModel> =>
    [...new Map(models.map((model) => [model.id, model])).values()].sort(
        (left, right) => left.id.localeCompare(right.id),
    );

const modelRecords = (
    value: unknown,
    idKey: string,
): ReadonlyArray<HarnessModel> => {
    if (!Array.isArray(value))
        throw new Error("Harness did not return a model list.");
    return value.map((item) => {
        const record = asRecord(item);
        const id = asString(record?.[idKey]);
        if (id === undefined || id.trim() === "")
            throw new Error("Harness returned an invalid model identifier.");
        const name = asString(record?.displayName);
        return { id, ...(name === undefined ? {} : { name }) };
    });
};

type MetadataExchange = {
    readonly initial: unknown;
    readonly receive: (
        record: JsonRecord,
        send: (record: unknown) => void,
    ) => ReadonlyArray<HarnessModel> | undefined;
};

/** Keep stdin open for handshakes and pagination, then terminate after metadata arrives. */
const exchangeModels = async (
    runner: CommandRunnerService,
    command: string,
    args: ReadonlyArray<string>,
    exchange: MetadataExchange,
    signal?: AbortSignal,
): Promise<ReadonlyArray<HarnessModel>> => {
    const stop = new AbortController();
    let models: ReadonlyArray<HarnessModel> | undefined;
    let failure: unknown;
    let write: (text: string) => void = () => {};
    const send = (record: unknown) => write(`${JSON.stringify(record)}\n`);
    try {
        const result = await runner.run(command, args, {
            timeoutMs: PROBE_TIMEOUT_MS,
            processGroup: true,
            signal:
                signal === undefined
                    ? stop.signal
                    : AbortSignal.any([signal, stop.signal]),
            onStdinReady: (ready) => {
                write = ready;
                send(exchange.initial);
            },
            onStdoutLine: (line) => {
                if (stop.signal.aborted) return;
                const record = parseLine(line);
                if (record === undefined) return;
                try {
                    models = exchange.receive(record, send);
                } catch (error) {
                    failure = error;
                }
                if (models !== undefined || failure !== undefined) stop.abort();
            },
        });
        if (models === undefined && failure === undefined) {
            throw new Error(
                result.stderr ||
                    `${command} exited without returning models (code ${result.exitCode}).`,
            );
        }
    } catch (error) {
        if (!(error instanceof CommandAbortedError) || !stop.signal.aborted)
            throw error;
    }
    signal?.throwIfAborted();
    if (failure !== undefined) throw failure;
    if (models === undefined)
        throw new Error(`${command} did not return models.`);
    return normalizeModels(models);
};

const claudeExchange = (): MetadataExchange => ({
    initial: {
        type: "control_request",
        request_id: "ralphie-models",
        request: { subtype: "initialize" },
    },
    receive: (record) => {
        const response = asRecord(record.response);
        if (
            record.type !== "control_response" ||
            response?.request_id !== "ralphie-models"
        )
            return undefined;
        if (response.subtype !== "success")
            throw new Error(
                asString(response.error) ?? "Claude model discovery failed.",
            );
        return modelRecords(asRecord(response.response)?.models, "value");
    },
});

const codexExchange = (): MetadataExchange => {
    const models: HarnessModel[] = [];
    const cursors = new Set<string>();
    return {
        initial: {
            id: 0,
            method: "initialize",
            params: { clientInfo: { name: "ralphie", version: "1" } },
        },
        receive: (record, send) => {
            if (record.id !== 0 && record.id !== 1) return undefined;
            const error = asRecord(record.error);
            if (error !== undefined)
                throw new Error(
                    asString(error.message) ?? "Codex model discovery failed.",
                );
            if (record.id === 0) {
                send({ method: "initialized", params: {} });
                send({ id: 1, method: "model/list", params: { limit: 100 } });
                return undefined;
            }
            const result = asRecord(record.result);
            models.push(...modelRecords(result?.data, "model"));
            const cursor = asString(result?.nextCursor);
            if (cursor === undefined) return models;
            if (cursors.has(cursor))
                throw new Error("Codex repeated its model-list cursor.");
            cursors.add(cursor);
            send({
                id: 1,
                method: "model/list",
                params: { limit: 100, cursor },
            });
            return undefined;
        },
    };
};

const listTextModels = async (
    runner: CommandRunnerService,
    command: "pi" | "opencode",
    signal?: AbortSignal,
): Promise<ReadonlyArray<HarnessModel>> => {
    const result = await runner.run(
        command,
        command === "pi" ? ["--list-models"] : ["models"],
        {
            timeoutMs: PROBE_TIMEOUT_MS,
            processGroup: true,
            ...(signal === undefined ? {} : { signal }),
        },
    );
    if (result.exitCode !== 0)
        throw new Error(
            result.stderr ||
                `${command} model listing exited with code ${result.exitCode}.`,
        );
    const lines = result.stdout
        .replace(/\x1b\[[0-9;]*m/g, "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    if (command === "opencode") {
        if (lines.some((line) => !/^\S+\/\S+$/.test(line)))
            throw new Error("Unrecognized OpenCode model-list output.");
        return normalizeModels(lines.map((id) => ({ id })));
    }
    if (lines.length === 0 || lines[0]?.startsWith("No models available"))
        return [];
    if (!/^provider\s+model\s+/.test(lines[0] ?? ""))
        throw new Error("Unrecognized pi model-list output.");
    return normalizeModels(
        lines.slice(1).map((line) => {
            const [provider, model] = line.split(/\s+/);
            if (provider === undefined || model === undefined)
                throw new Error("Invalid pi model-list row.");
            return { id: `${provider}/${model}` };
        }),
    );
};

/** Query the installed harness's own catalog without creating an agent turn. */
export const makeHarnessModelCatalog = (
    runner: CommandRunnerService,
): HarnessModelCatalog => ({
    list: (name, signal) => {
        if (name === "claude")
            return exchangeModels(
                runner,
                name,
                [
                    "-p",
                    "--input-format",
                    "stream-json",
                    "--output-format",
                    "stream-json",
                    "--verbose",
                    "--no-session-persistence",
                ],
                claudeExchange(),
                signal,
            );
        if (name === "codex")
            return exchangeModels(
                runner,
                name,
                ["app-server"],
                codexExchange(),
                signal,
            );
        return listTextModels(runner, name, signal);
    },
});