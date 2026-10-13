export type ConfigSchemaName = "config" | "repository";

const MODELINE_PREFIX = "# yaml-language-server: $schema=";

const RALPHIE_SCHEMA_URL =
    /^https:\/\/raw\.githubusercontent\.com\/beremaran\/ralphie\/v[^/\s]+\/schema\/(config|repository)\.schema\.json$/;

/** The published URL of a committed schema at a release tag. */
export const schemaUrl = (schema: ConfigSchemaName, version: string): string =>
    `https://raw.githubusercontent.com/beremaran/ralphie/v${version}/schema/${schema}.schema.json`;

export type ModelineOptions = {
    readonly schema: ConfigSchemaName;
    readonly version: string;
    /** Add Ralphie's modeline to a file that has none. */
    readonly addIfMissing: boolean;
};

const isSchemaModeline = (line: string): boolean =>
    line.startsWith(MODELINE_PREFIX);

/**
 * Brings the `yaml-language-server` modeline of a config file to the running
 * version. A Ralphie modeline from another version is rewritten, a file
 * without any modeline gets one only when `addIfMissing` is set, and a
 * modeline that points elsewhere is never touched.
 */
export const applyModeline = (
    content: string,
    { schema, version, addIfMissing }: ModelineOptions,
): string => {
    const lines = content.split("\n");
    const index = lines.findIndex(isSchemaModeline);
    if (index === -1) {
        return addIfMissing
            ? `${MODELINE_PREFIX}${schemaUrl(schema, version)}\n${content}`
            : content;
    }
    const url = (lines[index] ?? "").slice(MODELINE_PREFIX.length).trim();
    const match = RALPHIE_SCHEMA_URL.exec(url);
    if (match === null) return content;
    const current = match[1] as ConfigSchemaName;
    lines[index] = `${MODELINE_PREFIX}${schemaUrl(current, version)}`;
    return lines.join("\n");
};