import { isMapping } from "../overrides.ts";

export type SettingScope = "next-run" | "next-issue" | "now";
export type SettingChange = {
    readonly path: string;
    readonly scope: SettingScope;
};

/** ADR-0010: the boundary at which a saved key takes effect. */
export const settingScope = (path: string): SettingScope => {
    const key = path.split(".")[0];
    if (["maxIssuesInFlight", "concurrency", "history"].includes(key!))
        return "now";
    if (
        [
            "approval",
            "harnesses",
            "roles",
            "limits",
            "skills",
            "verify",
            "merge",
        ].includes(key!)
    )
        return "next-issue";
    return "next-run";
};

export const changedSettings = (
    before: unknown,
    after: unknown,
    prefix = "",
): ReadonlyArray<SettingChange> => {
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
    if (isMapping(before) || isMapping(after)) {
        const old = isMapping(before) ? before : {};
        const next = isMapping(after) ? after : {};
        return [
            ...new Set([...Object.keys(old), ...Object.keys(next)]),
        ].flatMap((key) =>
            changedSettings(
                old[key],
                next[key],
                prefix ? `${prefix}.${key}` : key,
            ),
        );
    }
    return prefix ? [{ path: prefix, scope: settingScope(prefix) }] : [];
};