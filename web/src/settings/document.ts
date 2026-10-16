import { isMap, parseDocument } from "yaml";

/** A key path into a YAML document, outermost key first. */
export type ConfigPath = ReadonlyArray<string>;

const isContainer = (value: unknown): boolean =>
    value !== null && typeof value === "object";

/** The plain value at a path, or `undefined` when it is absent or the text does not parse. */
export const readAt = (text: string, path: ConfigPath): unknown => {
    const document = parseDocument(text);
    if (document.errors.length > 0) return undefined;
    let value: unknown = document.toJS();
    for (const key of path) {
        if (!isContainer(value)) return undefined;
        value = (value as Record<string, unknown>)[key];
    }
    return value;
};

/** The first YAML error in the text, or `undefined` when it parses. */
export const parseProblem = (text: string): string | undefined =>
    parseDocument(text).errors[0]?.message;

/** Removes maps a delete left empty, so `harnesses: {}` never stays behind. */
const prune = (
    document: ReturnType<typeof parseDocument>,
    path: ConfigPath,
): void => {
    for (let depth = path.length - 1; depth >= 0; depth--) {
        const parent = path.slice(0, depth);
        const node = depth === 0 ? document.contents : document.getIn(parent);
        if (!isMap(node) || node.items.length > 0) return;
        if (depth === 0) document.contents = null;
        else document.deleteIn(parent);
    }
};

/**
 * Writes one value into the document and returns the new text. Only the node
 * at `path` changes, so comments on other keys survive. `undefined` deletes
 * the key. A scalar standing where a map is needed becomes a map.
 */
export const writeAt = (
    text: string,
    path: ConfigPath,
    value: unknown,
): string => {
    const document = parseDocument(text);
    if (value === undefined) {
        document.deleteIn(path);
        prune(document, path);
        // An emptied root prints as a trailing `null` line; drop it, keep the comments.
        return document.contents === null
            ? document.toString().replace(/(^|\n)null\n$/, "$1")
            : document.toString();
    }
    for (let depth = 1; depth < path.length; depth++) {
        const parent = path.slice(0, depth);
        // Scalars come back as plain values; collections come back as nodes.
        const current = document.getIn(parent);
        if (
            current !== undefined &&
            (current === null || typeof current !== "object")
        )
            document.setIn(parent, document.createNode({}));
    }
    document.setIn(path, value);
    return document.toString();
};