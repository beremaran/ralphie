/** A failed `/api` request. `code` and `message` come from the server's error envelope when it sent one. */
export class ApiError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.name = "ApiError";
        this.status = status;
        this.code = code;
    }
}

/** Builds an `ApiError` from a non-OK response and its parsed body. */
export const apiErrorFrom = (response: Response, body: unknown): ApiError => {
    if (
        body !== null &&
        typeof body === "object" &&
        "error" in body &&
        body.error !== null &&
        typeof body.error === "object" &&
        "code" in body.error &&
        "message" in body.error &&
        typeof body.error.code === "string" &&
        typeof body.error.message === "string"
    )
        return new ApiError(
            response.status,
            body.error.code,
            body.error.message,
        );
    return new ApiError(
        response.status,
        "http_error",
        response.statusText || `Request failed with status ${response.status}.`,
    );
};

/** Sends one `/api` request and parses its JSON body (`undefined` when there is none). */
export const sendApi = async (
    path: string,
    init: RequestInit = {},
): Promise<{ readonly response: Response; readonly body: unknown }> => {
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && !headers.has("Content-Type"))
        headers.set("Content-Type", "application/json");
    const response = await fetch(path, { ...init, headers });
    const body: unknown = await response.json().catch(() => undefined);
    return { response, body };
};

/** JSON request helper for `/api`. Resolves `undefined` for 204 responses. */
export const requestJson = async <T>(
    path: string,
    init: RequestInit = {},
): Promise<T> => {
    const { response, body } = await sendApi(path, init);
    if (!response.ok) throw apiErrorFrom(response, body);
    if (response.status === 204) return undefined as T;
    return body as T;
};