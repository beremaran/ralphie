/** Only the explicit local name and IP literals can reach the server. */
const allowedHost = (host: string, port: number): boolean => {
    try {
        const url = new URL(`http://${host}`);
        if (
            (url.host !== host &&
                !(port === 80 && `${url.hostname}:80` === host)) ||
            Number(url.port || 80) !== port
        )
            return false;
        if (url.hostname === "localhost") return true;
        if (url.hostname.startsWith("[") && url.hostname.endsWith("]"))
            return true;
        return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(url.hostname);
    } catch {
        return false;
    }
};

/** Guard every route before authentication, including static assets. */
export const requestIsAllowed = (request: Request, port: number): boolean => {
    const host = request.headers.get("Host");
    if (host === null || !allowedHost(host, port)) return false;
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== `http://${host}`) return false;
    const mutation = request.method !== "GET" && request.method !== "HEAD";
    if (mutation && origin === null) return false;
    const site = request.headers.get("Sec-Fetch-Site");
    if (!allowedFetchSite(request, site)) return false;
    return (
        !mutation ||
        request.headers
            .get("Content-Type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase() === "application/json"
    );
};

const allowedFetchSite = (request: Request, site: string | null): boolean => {
    if (site === null || site === "same-origin") return true;
    if (site !== "none" || request.method !== "GET") return false;
    const mode = request.headers.get("Sec-Fetch-Mode");
    const destination = request.headers.get("Sec-Fetch-Dest");
    return (
        (mode === null || mode === "navigate") &&
        (destination === null || destination === "document")
    );
};