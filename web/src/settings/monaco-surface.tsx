import { useEffect, useRef } from "react";
import * as monaco from "monaco-editor";
import { configureMonacoYaml, type JSONSchema } from "monaco-yaml";
import configSchema from "../../../schema/config.schema.json";
import repositorySchema from "../../../schema/repository.schema.json";
import type { ConfigSurfaceProps } from "./surface.tsx";

// Editor features run in workers. scripts/build.ts emits each worker entry beside the bundle under these names.
(globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment = {
    getWorker: (_workerId: string, label: string): Worker =>
        label === "yaml"
            ? new Worker(new URL("./yaml.worker.js", import.meta.url), {
                  type: "module",
              })
            : new Worker(new URL("./editor.worker.js", import.meta.url), {
                  type: "module",
              }),
};

type CreateWebWorker = typeof monaco.editor.createWebWorker;

/**
 * monaco-worker-manager 2.x (the version monaco-yaml uses) calls `createWebWorker` without the
 * `worker` descriptor that Monaco 0.55 requires. Monaco then silently runs the YAML language in the
 * page with the editor worker, which lacks YAML methods. Passing the label restores the YAML worker.
 */
const createLabelledWorker = (options: { readonly label?: string }) =>
    monaco.editor.createWebWorker({
        ...options,
        worker: { label: options.label },
    } as unknown as Parameters<CreateWebWorker>[0]);

const yamlHost = {
    ...monaco,
    editor: {
        ...monaco.editor,
        createWebWorker: createLabelledWorker as unknown as CreateWebWorker,
    },
} as typeof monaco;

const schemaFor = (file: string): JSONSchema =>
    (file === "config" ? configSchema : repositorySchema) as JSONSchema;

/** Monaco with YAML intellisense from the generated schemas. Loaded lazily by the raw editor. */
export const MonacoConfigSurface = ({
    file,
    label,
    value,
    markers,
    onChange,
}: ConfigSurfaceProps) => {
    const host = useRef<HTMLDivElement>(null);
    const model = useRef<monaco.editor.ITextModel>(null);
    const latestOnChange = useRef(onChange);
    latestOnChange.current = onChange;

    useEffect(() => {
        const element = host.current;
        if (element === null) return;
        const document = monaco.editor.createModel(
            value,
            "yaml",
            monaco.Uri.parse(`inmemory://ralphie/${file}.yaml`),
        );
        const yaml = configureMonacoYaml(yamlHost, {
            validate: true,
            completion: true,
            hover: true,
            enableSchemaRequest: false,
            schemas: [
                {
                    uri: `https://ralphie.invalid/${file === "config" ? "config" : "repository"}.schema.json`,
                    fileMatch: [document.uri.toString()],
                    schema: schemaFor(file),
                },
            ],
        });
        const editor = monaco.editor.create(element, {
            model: document,
            ariaLabel: label,
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            tabSize: 2,
            insertSpaces: true,
            wordWrap: "on",
        });
        const subscription = editor.onDidChangeModelContent(() =>
            latestOnChange.current(document.getValue()),
        );
        model.current = document;
        return () => {
            subscription.dispose();
            editor.dispose();
            document.dispose();
            yaml.dispose();
            model.current = null;
        };
    }, [file, label]);

    useEffect(() => {
        const document = model.current;
        if (document !== null && document.getValue() !== value)
            document.setValue(value);
    }, [value]);

    useEffect(() => {
        const document = model.current;
        if (document === null) return;
        monaco.editor.setModelMarkers(
            document,
            "ralphie",
            markers.map((marker) => {
                const line = Math.min(marker.line, document.getLineCount());
                return {
                    startLineNumber: line,
                    startColumn: 1,
                    endLineNumber: line,
                    endColumn: document.getLineMaxColumn(line),
                    message: marker.message,
                    severity: monaco.MarkerSeverity.Error,
                };
            }),
        );
    }, [markers]);

    return <div ref={host} className="h-[60vh] min-h-72 rounded border" />;
};