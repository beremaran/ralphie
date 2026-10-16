import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import * as ts from "typescript";
import { dirname, join, relative, resolve } from "node:path";

const SRC = resolve(import.meta.dir, "..", "src");

const ROOT_MODULES = new Set([
    "build-info.ts",
    "cli.ts",
    "command.ts",
    "options.ts",
    "runtime.ts",
]);

const sourceFiles = async (): Promise<readonly string[]> => {
    const entries = await readdir(SRC, { recursive: true });
    return entries
        .filter((entry) => entry.endsWith(".ts"))
        .map((entry) => join(SRC, entry))
        .sort();
};

const importSpecifiers = async (file: string): Promise<readonly string[]> => {
    const source = await readFile(file, "utf8");
    return [...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].flatMap(
        (match) => (match[1] === undefined ? [] : [match[1]]),
    );
};

type ImportEdge = {
    readonly specifier: string;
    readonly target: string;
};

/** Import edges of one file, resolved relative to `src/`. */
const importEdges = async (file: string): Promise<readonly ImportEdge[]> => {
    const edges: ImportEdge[] = [];
    for (const specifier of await importSpecifiers(file)) {
        edges.push({
            specifier,
            target: specifier.startsWith(".")
                ? relative(SRC, resolve(dirname(file), specifier))
                : specifier,
        });
    }
    return edges;
};

const relativePath = (file: string): string => relative(SRC, file);

const isAdapterPath = (target: string): boolean =>
    target.startsWith("adapters/") || target.includes("/adapters/");

const offenders = async (
    predicate: (file: string) => boolean,
    forbidden: (edge: ImportEdge, file: string) => boolean,
): Promise<readonly string[]> => {
    const found: string[] = [];
    for (const file of await sourceFiles()) {
        if (!predicate(file)) continue;
        for (const edge of await importEdges(file)) {
            if (forbidden(edge, file)) {
                found.push(`${relativePath(file)} -> ${edge.specifier}`);
            }
        }
    }
    return found;
};

const IO_MODULES = new Set([
    "node:fs",
    "node:fs/promises",
    "node:child_process",
    "bun",
    "proper-lockfile",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
]);

describe("hexagonal boundaries", () => {
    test("adapters are imported only by the composition root or their own context", async () => {
        expect(
            await offenders(
                () => true,
                ({ target }, file) => {
                    if (!isAdapterPath(target)) return false;
                    const importer = relativePath(file);
                    if (
                        importer === "runtime.ts" ||
                        importer === "command.ts"
                    ) {
                        return false;
                    }
                    const adapterContext = target.split("/")[0] ?? target;
                    return !importer.startsWith(`${adapterContext}/adapters/`);
                },
            ),
        ).toEqual([]);
    });

    test("non-adapter code does not import I/O or vendor SDKs", async () => {
        expect(
            await offenders(
                (file) => !relativePath(file).includes("/adapters/"),
                ({ target }) => IO_MODULES.has(target),
            ),
        ).toEqual([]);
    });

    test("the GitHub SDK stays confined to the GitHub adapters", async () => {
        expect(
            await offenders(
                (file) => !relativePath(file).startsWith("github/adapters/"),
                ({ target }) => target === "octokit",
            ),
        ).toEqual([]);
    });

    test("ports, domain, and app modules never import adapters", async () => {
        expect(
            await offenders(
                (file) => {
                    const path = relativePath(file);
                    return (
                        path.endsWith("ports.ts") ||
                        path.includes("/domain/") ||
                        path.includes("/app/")
                    );
                },
                ({ target }) => isAdapterPath(target),
            ),
        ).toEqual([]);
    });

    test("contexts do not import the composition root", async () => {
        expect(
            await offenders(
                (file) => !ROOT_MODULES.has(relativePath(file)),
                ({ target }) =>
                    target.startsWith(".") && ROOT_MODULES.has(target),
            ),
        ).toEqual([]);
    });

    test("the progress adapter is imported only by the composition root", async () => {
        expect(
            await offenders(
                () => true,
                ({ target }, file) => {
                    if (!target.startsWith("progress/adapters/")) return false;
                    const importer = relativePath(file);
                    return (
                        !importer.startsWith("progress/adapters/") &&
                        importer !== "command.ts" &&
                        importer !== "runtime.ts"
                    );
                },
            ),
        ).toEqual([]);
    });

    test("progress output consumes session events, never a harness's native events", async () => {
        expect(
            await offenders(
                (file) => relativePath(file).startsWith("progress/"),
                ({ target }) =>
                    target.startsWith("agent/") ||
                    target.startsWith("pi/") ||
                    target.startsWith("@earendil-works/"),
            ),
        ).toEqual([]);
    });

    test("harness code outside its adapters is free of process and vendor imports", async () => {
        expect(
            await offenders(
                (file) => {
                    const path = relativePath(file);
                    return (
                        path.startsWith("harness/") &&
                        !path.startsWith("harness/adapters/")
                    );
                },
                ({ target }) =>
                    target.startsWith("process/") ||
                    target.startsWith("@") ||
                    target.startsWith("node:"),
            ),
        ).toEqual([]);
    });

    test("only inbound adapters and the progress adapter write to process streams", async () => {
        const allowed = (path: string): boolean =>
            path === "cli.ts" ||
            path === "command.ts" ||
            path.startsWith("progress/adapters/");
        const found: string[] = [];
        for (const file of await sourceFiles()) {
            const path = relativePath(file);
            if (allowed(path)) continue;
            const source = await readFile(file, "utf8");
            if (/process\.(?:stdout|stderr)|console\./.test(source)) {
                found.push(path);
            }
        }
        expect(found).toEqual([]);
    });
});
const WEB = resolve(import.meta.dir, "..", "web");

const webSources = async (): Promise<readonly string[]> =>
    (await readdir(WEB, { recursive: true }))
        .filter((entry) => /\.tsx?$/.test(entry))
        .map((entry) => join(WEB, entry));

describe("browser boundaries", () => {
    test("browser code uses browser dependencies and only server port or domain types", async () => {
        const found: string[] = [];
        for (const file of await webSources()) {
            const text = await readFile(file, "utf8");
            const source = ts.createSourceFile(
                file,
                text,
                ts.ScriptTarget.Latest,
                true,
                file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
            );
            const check = (node: ts.Node): void => {
                const edge = browserImport(node);
                if (edge !== undefined && forbiddenBrowserImport(file, edge)) {
                    found.push(`${relative(WEB, file)} -> ${edge.specifier}`);
                }
                ts.forEachChild(node, check);
            };
            check(source);
        }
        expect(found).toEqual([]);
    });

    test("server code never imports the browser tree", async () => {
        const found: string[] = [];
        for (const file of await sourceFiles()) {
            for (const specifier of await importSpecifiers(file)) {
                if (resolve(dirname(file), specifier).startsWith(`${WEB}/`)) {
                    found.push(`${relativePath(file)} -> ${specifier}`);
                }
            }
        }
        expect(found).toEqual([]);
    });

    test("network access stays in api and projection has deterministic inputs", async () => {
        const found: string[] = [];
        for (const file of await webSources()) {
            const path = relative(WEB, file);
            const source = await readFile(file, "utf8");
            if (
                !path.startsWith("src/api/") &&
                /\b(?:fetch\s*\(|EventSource\b)/.test(source)
            )
                found.push(path);
            if (
                path.startsWith("src/projection/") &&
                /\b(?:Date\.now\s*\(|new\s+Date\s*\(\s*\)|Math\.random\s*\()/.test(
                    source,
                )
            )
                found.push(path);
        }
        expect(found).toEqual([]);
    });
});

type BrowserImport = { specifier: string; typeOnly: boolean };

const browserImport = (node: ts.Node): BrowserImport | undefined => {
    if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
    ) {
        const typeOnly = ts.isImportDeclaration(node)
            ? node.importClause?.isTypeOnly === true
            : node.isTypeOnly;
        return { specifier: node.moduleSpecifier.text, typeOnly };
    }
    if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
    ) {
        return { specifier: node.argument.literal.text, typeOnly: true };
    }
    return callImport(node);
};

const callImport = (node: ts.Node): BrowserImport | undefined => {
    if (!ts.isCallExpression(node)) return undefined;
    if (
        node.expression.kind !== ts.SyntaxKind.ImportKeyword &&
        node.expression.getText() !== "require"
    )
        return undefined;
    const argument = node.arguments[0];
    if (argument === undefined || !ts.isStringLiteral(argument))
        return undefined;
    return { specifier: argument.text, typeOnly: false };
};

const forbiddenBrowserImport = (file: string, edge: BrowserImport): boolean => {
    const name = edge.specifier;
    if (relative(WEB, file).startsWith("tests/") && name === "bun:test")
        return false;
    if (
        /^(?:node:|bun(?::|$)|openai(?:\/|$)|proper-lockfile(?:\/|$)|(?:@octokit\/|octokit(?:\/|$))|@(?:anthropic-ai|openai|opencode-ai|earendil-works|mariozechner)\/)/.test(
            name,
        )
    )
        return true;
    const target = name.startsWith("@/")
        ? resolve(WEB, "src", name.slice(2))
        : resolve(dirname(file), name);
    if (!target.startsWith(`${SRC}/`)) return false;
    return (
        !edge.typeOnly ||
        !(
            target.endsWith("/ports.ts") ||
            target.endsWith("/domain.ts") ||
            target.includes("/domain/")
        )
    );
};