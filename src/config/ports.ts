/** A configuration file as read from disk, or the fact that none exists. */
export type ConfigDocument =
    | { readonly found: false }
    | { readonly found: true; readonly content: unknown };

/**
 * Outbound port for reading YAML configuration. Parsing stays behind the port
 * so the loader never depends on a YAML implementation or the filesystem.
 */
export type ConfigDocumentReader = {
    /** Parse the YAML file at `path`; `found: false` when no file exists. */
    readonly read: (path: string) => Promise<ConfigDocument>;
    /**
     * Every file under `directory`, recursively, as `/`-separated paths
     * relative to it. Empty when the directory does not exist.
     */
    readonly listFiles: (directory: string) => Promise<ReadonlyArray<string>>;
    /** Parse one YAML value, such as the right-hand side of `--set`. */
    readonly parseValue: (text: string) => unknown;
};

/** Outbound port for creating the starter configuration files. */
export type ConfigDocumentWriter = {
    /**
     * Create the file (and its parent directories) with `content`, unless one
     * already exists. Returns false, leaving the file untouched, when it does.
     */
    readonly createIfAbsent: (
        path: string,
        content: string,
    ) => Promise<boolean>;
    /** Create the directory (and its parents) when it does not exist. */
    readonly ensureDirectory: (path: string) => Promise<void>;
};
/** Raw editor document. Hashes identify the exact bytes, including comments. */
export type EditableConfigDocument = {
    readonly text: string;
    readonly hash: string;
};
export type ConfigSaveResult =
    | { readonly kind: "saved"; readonly document: EditableConfigDocument }
    | { readonly kind: "conflict" };

/** Logical names only: `config` or `repos/<owner>/<repo>`, never disk paths. */
export type ConfigDocumentStore = {
    readonly read: (
        file: string,
    ) => Promise<EditableConfigDocument | undefined>;
    readonly listRepositories: () => Promise<ReadonlyArray<string>>;
    readonly parse: (text: string) => unknown;
    readonly create: (file: string, text: string) => Promise<boolean>;
    readonly save: (
        file: string,
        text: string,
        expectedHash: string,
    ) => Promise<ConfigSaveResult>;
    readonly remove: (file: string) => Promise<void>;
};