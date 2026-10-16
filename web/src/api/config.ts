import { ApiError, apiErrorFrom, sendApi } from "./client.ts";

/** `config` for `config.yaml`, or `repos/<owner>/<repo>` for one repository file. */
export type ConfigFile = string;

export type ConfigDiagnostic = {
    readonly file?: string;
    readonly message: string;
};

/** ADR-0010: when a changed key takes effect. */
export type ConfigScope = "next-run" | "next-issue" | "now";

export type ConfigChange = {
    readonly path: string;
    readonly scope: ConfigScope;
};

/** The server's verdict on one document's text, layered with every repository it affects. */
export type ConfigValidation = {
    readonly valid: boolean;
    readonly diagnostics: ReadonlyArray<ConfigDiagnostic>;
    readonly changes: ReadonlyArray<ConfigChange>;
};

/** A loaded document. `etag` is the server's quoted hash, sent back verbatim as `If-Match`. */
export type ConfigDocument = {
    readonly file: ConfigFile;
    readonly text: string;
    readonly etag: string;
};

export type ConfigSaveResult =
    | {
          readonly kind: "saved";
          readonly document: ConfigDocument;
          readonly changes: ReadonlyArray<ConfigChange>;
      }
    | { readonly kind: "conflict" }
    | {
          readonly kind: "invalid";
          readonly diagnostics: ReadonlyArray<ConfigDiagnostic>;
          readonly changes: ReadonlyArray<ConfigChange>;
      };

const documentPath = (file: ConfigFile): string => `/api/config/${file}`;

const etagFrom = (response: Response): string => {
    const etag = response.headers.get("ETag");
    if (etag === null)
        throw new ApiError(
            response.status,
            "http_error",
            "The server did not send a document version.",
        );
    return etag;
};

const textFrom = (body: unknown): string => {
    if (
        body !== null &&
        typeof body === "object" &&
        "text" in body &&
        typeof body.text === "string"
    )
        return body.text;
    throw new ApiError(200, "http_error", "The server sent no document text.");
};

const validationFrom = (body: unknown): ConfigValidation =>
    body as ConfigValidation;

/** Loads the raw text and its version. */
export const loadConfigDocument = async (
    file: ConfigFile,
): Promise<ConfigDocument> => {
    const { response, body } = await sendApi(documentPath(file));
    if (!response.ok) throw apiErrorFrom(response, body);
    return { file, text: textFrom(body), etag: etagFrom(response) };
};

/** Validates draft text without saving it. Invalid text is a normal 200 result. */
export const validateConfigText = async (
    file: ConfigFile,
    text: string,
): Promise<ConfigValidation> => {
    const { response, body } = await sendApi(`${documentPath(file)}/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
    });
    if (!response.ok) throw apiErrorFrom(response, body);
    return validationFrom(body);
};

/** Saves text guarded by the version the editor loaded. 412 and 422 are outcomes, not errors. */
export const saveConfigText = async (
    document: ConfigDocument,
    text: string,
): Promise<ConfigSaveResult> => {
    const { response, body } = await sendApi(documentPath(document.file), {
        method: "PUT",
        headers: {
            "Content-Type": "application/json",
            "If-Match": document.etag,
        },
        body: JSON.stringify({ text }),
    });
    if (response.status === 412) return { kind: "conflict" };
    if (response.status === 422) {
        const result = validationFrom(body);
        return {
            kind: "invalid",
            diagnostics: result.diagnostics,
            changes: result.changes,
        };
    }
    if (!response.ok) throw apiErrorFrom(response, body);
    const changes =
        body !== null &&
        typeof body === "object" &&
        "changes" in body &&
        Array.isArray(body.changes)
            ? (body.changes as ConfigChange[])
            : [];
    return {
        kind: "saved",
        document: {
            file: document.file,
            text: textFrom(body),
            etag: etagFrom(response),
        },
        changes,
    };
};