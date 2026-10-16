import { RalphieError } from "../shared/error.ts";

/** Validate the complete logical name before an adapter resolves it. */
export const configDocumentName = (file: string): string => {
    if (file === "config") return file;
    const parts = file.split("/");
    if (
        parts.length === 3 &&
        parts[0] === "repos" &&
        parts
            .slice(1)
            .every(
                (part) =>
                    /^[A-Za-z0-9_.-]+$/.test(part) &&
                    part !== "." &&
                    part !== "..",
            )
    )
        return file;
    throw new RalphieError({ message: "Invalid configuration document name." });
};