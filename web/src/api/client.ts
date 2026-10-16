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

const errorFrom = async (response: Response): Promise<ApiError> => {
    const body: unknown = await response.json().catch(() => undefined);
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

/** JSON request helper for `/api`. Resolves `undefined` for 204 responses. */
export const requestJson = async <T>(
    path: string,
    init: RequestInit = {},
): Promise<T> => {
    const response = await fetch(path, {
        ...init,
        headers: { Accept: "application/json", ...init.headers },
    });
    if (!response.ok) throw await errorFrom(response);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
};