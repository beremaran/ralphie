import { RalphieError } from "../../src/shared/error.ts";
import { configDocumentName } from "../../src/config/document-name.ts";
import type { ConfigDocumentStore } from "../../src/config/ports.ts";

export const makeMemoryConfigDocumentStore = (
    initial: Readonly<Record<string, string>> = {},
): ConfigDocumentStore => {
    const files = new Map(Object.entries(initial));
    const document = (text: string) => ({
        text,
        hash: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    });
    return {
        read: async (file) => {
            const text = files.get(configDocumentName(file));
            return text === undefined ? undefined : document(text);
        },
        listRepositories: async () =>
            [...files.keys()]
                .filter((file) => file.startsWith("repos/"))
                .map((file) => `${file.slice(6)}.yaml`)
                .sort(),
        parse: (text) => Bun.YAML.parse(text),
        create: async (file, text) => {
            configDocumentName(file);
            if (files.has(file)) return false;
            files.set(file, text);
            return true;
        },
        save: async (file, text, hash) => {
            const prior = files.get(configDocumentName(file));
            if (prior === undefined || document(prior).hash !== hash)
                return { kind: "conflict" };
            files.set(file, text);
            return { kind: "saved", document: document(text) };
        },
        remove: async (file) => {
            if (file === "config")
                throw new RalphieError({
                    message: "The global configuration cannot be untracked.",
                });
            files.delete(configDocumentName(file));
        },
    };
};