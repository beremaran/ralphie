import {
    mkdir,
    open,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    stat,
    writeFile,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { parseDocument } from "yaml";
import type {
    ConfigDocumentStore,
    EditableConfigDocument,
    ConfigSaveResult,
} from "../ports.ts";
import { configDocumentName } from "../document-name.ts";
import { hasErrorCode, RalphieError } from "../../shared/error.ts";

const document = (text: string): EditableConfigDocument => ({
    text,
    hash: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
});
const read = async (
    path: string,
): Promise<EditableConfigDocument | undefined> => {
    try {
        return document(await readFile(path, "utf8"));
    } catch (error) {
        if (hasErrorCode(error, "ENOENT")) return undefined;
        throw error;
    }
};

/** Parser errors omit source excerpts so error responses never echo values. */
const parse = (text: string): unknown => {
    const parsed = parseDocument(text.replace(/^\uFEFF/, ""), {
        version: "1.2",
        merge: true,
    });
    if (parsed.errors.length > 0) {
        const error = parsed.errors[0]!;
        const location = error.linePos?.[0];
        throw new RalphieError({
            message: `Invalid YAML (${error.code})${location ? ` at line ${location.line}, column ${location.col}` : ""}.`,
        });
    }
    return parsed.toJS();
};

const persist = async (
    path: string,
    text: string,
    expectedHash: string,
): Promise<ConfigSaveResult> => {
    const current = await read(path);
    if (current === undefined || current.hash !== expectedHash)
        return { kind: "conflict" };
    const target = await realpath(path);
    const mode = (await stat(target)).mode;
    const temporary = `${target}.tmp-${crypto.randomUUID()}`;
    const backupTemporary = `${temporary}.bak`;
    try {
        const handle = await open(temporary, "wx", mode);
        try {
            // open() applies the umask; restore the original permission bits.
            await handle.chmod(mode & 0o7777);
            await handle.writeFile(text, "utf8");
            await handle.sync();
        } finally {
            await handle.close();
        }
        const latest = await read(path);
        if (latest?.hash !== expectedHash) return { kind: "conflict" };
        const backup = await open(backupTemporary, "wx", mode);
        try {
            await backup.chmod(mode & 0o7777);
            await backup.writeFile(current.text, "utf8");
            await backup.sync();
        } finally {
            await backup.close();
        }
        await rename(backupTemporary, `${target}.bak`);
        await rename(temporary, target);
        return { kind: "saved", document: document(text) };
    } finally {
        await Promise.all([
            rm(temporary, { force: true }),
            rm(backupTemporary, { force: true }),
        ]);
    }
};

/** Serializes mutations so concurrent requests cannot both save one hash. */
export const makeYamlDocumentStore = (
    directory: string,
): ConfigDocumentStore => {
    const pathFor = (file: string) =>
        join(directory, `${configDocumentName(file)}.yaml`);
    let pending: Promise<unknown> = Promise.resolve();
    const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
        const result = pending.then(operation);
        pending = result.catch(() => undefined);
        return result;
    };
    return {
        parse,
        read: (file) => read(pathFor(file)),
        listRepositories: async () => {
            const root = join(directory, "repos");
            try {
                const entries = await readdir(root, {
                    recursive: true,
                    withFileTypes: true,
                });
                return entries
                    .filter(
                        (entry) =>
                            !entry.isDirectory() &&
                            /\.ya?ml$/i.test(entry.name),
                    )
                    .map((entry) =>
                        relative(root, join(entry.parentPath, entry.name))
                            .split(sep)
                            .join("/"),
                    )
                    .sort();
            } catch (error) {
                if (hasErrorCode(error, "ENOENT")) return [];
                throw error;
            }
        },
        create: (file, text) =>
            mutate(async () => {
                const path = pathFor(file);
                await mkdir(dirname(path), { recursive: true });
                try {
                    await writeFile(path, text, { flag: "wx" });
                    return true;
                } catch (error) {
                    if (hasErrorCode(error, "EEXIST")) return false;
                    throw error;
                }
            }),
        save: (file, text, hash) =>
            mutate(() => persist(pathFor(file), text, hash)),
        remove: (file) =>
            mutate(async () => {
                if (file === "config")
                    throw new RalphieError({
                        message:
                            "The global configuration cannot be untracked.",
                    });
                await rm(pathFor(file), { force: true });
            }),
    };
};