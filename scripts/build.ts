#!/usr/bin/env bun

import { watch } from "node:fs";
import { resolve } from "node:path";
import tailwind from "bun-plugin-tailwind";

import packageJson from "../package.json";
import { LOCAL_BUILD_COMMIT_SHA, type BuildInfo } from "../src/build-info.ts";

const valueForOption = (
    args: ReadonlyArray<string>,
    option: string,
): string | undefined => {
    const index = args.indexOf(option);
    if (index === -1) return undefined;

    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
        throw new Error(`${option} requires a value.`);
    }
    return value;
};

const build = async (): Promise<void> => {
    const args = Bun.argv.slice(2);
    const buildInfo: BuildInfo = {
        version: valueForOption(args, "--version") ?? packageJson.version,
        commitSha:
            valueForOption(args, "--commit-sha") ?? LOCAL_BUILD_COMMIT_SHA,
    };
    const result = await Bun.build({
        entrypoints: ["./index.ts"],
        target: "bun",
        outdir: "./dist",
        naming: { entry: "ralphie.js" },
        define: {
            RALPHIE_BUILD_INFO: JSON.stringify(buildInfo),
        },
    });

    if (result.success) return;
    for (const log of result.logs) console.error(log);
    throw new Error("Build failed.");
};

const buildWeb = async (): Promise<void> => {
    const result = await Bun.build({
        // Monaco's workers are separate scripts: each is an entry, emitted as <name>.js beside the bundle.
        entrypoints: [
            "./web/index.html",
            "./web/src/settings/editor.worker.ts",
            "./web/src/settings/yaml.worker.ts",
        ],
        target: "browser",
        // History routes must load assets from the server root on refresh.
        publicPath: "/",
        outdir: "./dist/ui",
        splitting: true,
        plugins: [tailwind],
        // Worker entries keep their source names at the bundle root, where the Monaco workers look for them.
        naming: {
            entry: "[name].[ext]",
            chunk: "chunk-[hash].[ext]",
            asset: "[name]-[hash].[ext]",
        },
    });
    if (!result.success)
        throw new AggregateError(result.logs, "UI build failed.");
    const html = await Bun.file("./dist/ui/index.html").text();
    for (const match of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
        const asset = match[1];
        if (asset === undefined) continue;
        if (
            !(await Bun.file(
                resolve("dist/ui", asset.replace(/^\//, "")),
            ).exists())
        ) {
            throw new Error(`UI build references missing asset: ${asset}`);
        }
    }
};

if (Bun.argv.includes("--watch-web")) {
    await buildWeb();
    let pending = Promise.resolve();
    watch("web", { recursive: true }, () => {
        pending = pending.then(buildWeb).catch(console.error);
    });
} else {
    await build();
    await buildWeb();
}