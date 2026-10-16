import type {
    ConfigChange,
    ConfigDiagnostic,
    ConfigScope,
} from "../api/config.ts";

/** A diagnostic placed on one line of the document. */
export type DiagnosticMarker = {
    readonly line: number;
    readonly message: string;
};

export type DiffLine = {
    readonly kind: "same" | "added" | "removed";
    readonly text: string;
};

const SCOPE_LABELS: Record<ConfigScope, string> = {
    now: "Applies now",
    "next-issue": "Applies to the next issue started",
    "next-run": "Applies on the next run",
};

export const scopeLabel = (scope: ConfigScope): string => SCOPE_LABELS[scope];

/** Changing `workspace` makes Ralphie delete run directories under the new path. */
export const changesWorkspace = (
    changes: ReadonlyArray<ConfigChange>,
): boolean =>
    changes.some(
        ({ path }) => path === "workspace" || path.startsWith("workspace."),
    );

const keyLine = (
    lines: ReadonlyArray<string>,
    key: string,
): number | undefined => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`^\\s*(?:-\\s+)?["']?${escaped}["']?\\s*:`);
    const index = lines.findIndex((line) => pattern.test(line));
    return index === -1 ? undefined : index + 1;
};

/** Places each message on the deepest key its dotted path names, or on line 1. */
const markersFor = (
    lines: ReadonlyArray<string>,
    message: string,
): DiagnosticMarker[] => {
    const colon = message.indexOf(": ");
    const prefix = colon > 0 ? message.slice(0, colon) : "";
    const segments = /^[\w.-]+$/.test(prefix) ? prefix.split(".") : [];
    for (let depth = segments.length; depth > 0; depth--) {
        const line = keyLine(lines, segments[depth - 1]!);
        if (line !== undefined) return [{ line, message }];
    }
    return [{ line: 1, message }];
};

/** Maps server diagnostics (one per line of message text) onto document lines. */
export const diagnosticMarkers = (
    text: string,
    diagnostics: ReadonlyArray<ConfigDiagnostic>,
): DiagnosticMarker[] => {
    const lines = text.split("\n");
    return diagnostics.flatMap(({ message }) =>
        message.split("\n").flatMap((part) => markersFor(lines, part)),
    );
};

const lcsTable = (
    before: ReadonlyArray<string>,
    after: ReadonlyArray<string>,
): number[][] => {
    const table = Array.from({ length: before.length + 1 }, () =>
        new Array<number>(after.length + 1).fill(0),
    );
    for (let i = before.length - 1; i >= 0; i--)
        for (let j = after.length - 1; j >= 0; j--)
            table[i]![j] =
                before[i] === after[j]
                    ? table[i + 1]![j + 1]! + 1
                    : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    return table;
};

/** Line diff between the saved text and the draft, in document order. */
export const lineDiff = (before: string, after: string): DiffLine[] => {
    const a = before.split("\n");
    const b = after.split("\n");
    const table = lcsTable(a, b);
    const out: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
        if (a[i] === b[j]) {
            out.push({ kind: "same", text: a[i]! });
            i++;
            j++;
        } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
            out.push({ kind: "removed", text: a[i]! });
            i++;
        } else {
            out.push({ kind: "added", text: b[j]! });
            j++;
        }
    }
    for (; i < a.length; i++) out.push({ kind: "removed", text: a[i]! });
    for (; j < b.length; j++) out.push({ kind: "added", text: b[j]! });
    return out;
};