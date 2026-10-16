import type { ConfigScope } from "../api/config.ts";
import { readAt, writeAt, type ConfigPath } from "./document.ts";

// The browser cannot import the server's modules, so these mirror them.
// Each constant names its source; tests pin the behaviour they drive.

/** `src/harness/ports.ts` HARNESS_NAMES. */
export const HARNESS_NAMES = ["claude", "codex", "pi", "opencode"] as const;

/** `src/harness/ports.ts` UNVERIFIED_HARNESSES. */
const UNVERIFIED_HARNESSES: ReadonlyArray<string> = ["opencode"];

/** `src/harness/ports.ts` HARNESS_ROLES. */
const HARNESS_ROLES = [
    "triager",
    "hand-off-verifier",
    "implementer",
    "fixer",
    "standards-reviewer",
    "spec-reviewer",
    "resolution-verifier",
] as const;

/** `src/issues/domain/triage-roles.ts` TRIAGE_ROLES. */
const TRIAGE_ROLES = [
    "needs-triage",
    "needs-info",
    "ready-for-agent",
    "ready-for-human",
    "wontfix",
] as const;

/** `src/config/settings.ts` INTAKE_SORTS. */
const INTAKE_SORTS = [
    "created",
    "created:asc",
    "created:desc",
    "updated",
    "updated:asc",
    "updated:desc",
    "comments",
    "comments:asc",
    "comments:desc",
] as const;

/** `src/harness/app/roles.ts` DEFAULT_HARNESS. */
const DEFAULT_HARNESS = "claude";

/** `src/config/settings.ts` DEFAULT_MAX_ISSUES_IN_FLIGHT. */
export const DEFAULT_MAX_ISSUES_IN_FLIGHT = 4;

const REVIEWER_ROLES: ReadonlyArray<string> = [
    "standards-reviewer",
    "spec-reviewer",
];

/** `src/config/app/settings-scope.ts` settingScope, by top-level key. */
const NOW_KEYS = ["maxIssuesInFlight", "concurrency", "history"];
const NEXT_ISSUE_KEYS = [
    "approval",
    "harnesses",
    "roles",
    "limits",
    "skills",
    "verify",
    "merge",
];

/** When a saved key takes effect (ADR-0010). */
export const scopeOf = (path: ConfigPath): ConfigScope => {
    const key = path[0] ?? "";
    if (NOW_KEYS.includes(key)) return "now";
    if (NEXT_ISSUE_KEYS.includes(key)) return "next-issue";
    return "next-run";
};

type FieldKind = "text" | "number" | "select" | "checkbox" | "list";

export type FieldSpec = {
    /** Unique per field; the YAML path joined with "/". */
    readonly id: string;
    readonly path: ConfigPath;
    readonly label: string;
    readonly kind: FieldKind;
    /** Select values; the empty string means "unset". */
    readonly options?: ReadonlyArray<string>;
    readonly placeholder?: string;
    readonly help?: string;
    /** A toggle whose off position removes the key instead of writing `false`. */
    readonly unsetWhenFalse?: boolean;
};

type RoleRowSpec = {
    readonly role: string;
    readonly shared: boolean;
};

export type FormGroup = {
    readonly id: string;
    readonly title: string;
    readonly help?: string;
    readonly fields: ReadonlyArray<FieldSpec>;
    readonly roles?: ReadonlyArray<RoleRowSpec>;
};

/** A display value: text, select and number fields hold strings; toggles hold booleans. */
export type FieldDisplay = string | boolean;

const field = (
    path: ConfigPath,
    label: string,
    kind: FieldKind,
    extra: Omit<Partial<FieldSpec>, "id" | "path" | "label" | "kind"> = {},
): FieldSpec => ({ id: path.join("/"), path, label, kind, ...extra });

const APPROVALS = ["", "safe", "yolo"] as const;

const harnessFields = (harness: string): FieldSpec[] => [
    field(["harnesses", harness, "model"], `${harness} model`, "text", {
        placeholder: "Harness default",
    }),
    field(["harnesses", harness, "effort"], `${harness} effort`, "text", {
        placeholder: "Harness default",
    }),
    field(["harnesses", harness, "approval"], `${harness} approval`, "select", {
        options: APPROVALS,
    }),
    ...(UNVERIFIED_HARNESSES.includes(harness)
        ? [
              field(
                  ["harnesses", harness, "experimental"],
                  `${harness} experimental`,
                  "checkbox",
                  {
                      unsetWhenFalse: true,
                      help: `${harness} has not been verified against a live model. Turn this on to run roles on it anyway.`,
                  },
              ),
          ]
        : []),
];

/** One group per top-level key, titled with that key, as the ticket asks. */
const keyGroup = (
    key: string,
    fields: ReadonlyArray<FieldSpec>,
    extra: Partial<FormGroup> = {},
): FormGroup => ({ id: key, title: key, fields, ...extra });

/** `config.yaml` keys that only it may set. */
const GLOBAL_GROUPS: ReadonlyArray<FormGroup> = [
    keyGroup("workspace", [
        field(["workspace"], "Workspace", "text", {
            placeholder: "~/.ralphie",
            help: "Ralphie deletes run directories under this path. Use a directory dedicated to Ralphie.",
        }),
    ]),
    keyGroup("maxIssuesInFlight", [
        field(["maxIssuesInFlight"], "Max issues in flight", "number", {
            placeholder: String(DEFAULT_MAX_ISSUES_IN_FLIGHT),
            help: "Caps issues in flight across every run in the process.",
        }),
    ]),
];

/** Repository-file keys that only a repository file may set. */
const REPOSITORY_GROUPS: ReadonlyArray<FormGroup> = [
    keyGroup("branch", [
        field(["branch"], "Branch", "text", {
            placeholder: "Repository default",
        }),
    ]),
    keyGroup("merge", [
        field(["merge"], "Merge", "select", { options: ["", "auto", "human"] }),
    ]),
    keyGroup("concurrency", [
        field(["concurrency"], "Concurrency", "number", { placeholder: "1" }),
    ]),
    keyGroup("verify", [
        field(["verify"], "Verify commands", "list", {
            help: "Comma-separated commands run before a delivery.",
        }),
    ]),
];

/** Every group of one file, in the order the form shows them. */
export const formGroups = (file: "config" | "repository"): FormGroup[] => [
    ...(file === "config" ? GLOBAL_GROUPS : REPOSITORY_GROUPS),
    keyGroup("approval", [
        field(["approval"], "Approval mode", "select", { options: APPROVALS }),
    ]),
    keyGroup("harnesses", HARNESS_NAMES.flatMap(harnessFields), {
        help: "Model, effort and approval for each harness. Empty inherits the harness's own default.",
    }),
    {
        id: "roles",
        title: "roles",
        help: "Which harness runs each role. Empty inherits the shared assignment shown above it.",
        fields: [],
        roles: [
            { role: "default", shared: true },
            { role: "reviewer", shared: true },
            ...HARNESS_ROLES.map((role) => ({ role, shared: false })),
        ],
    },
    keyGroup("intake", [
        field(["intake", "requireLabels"], "Require labels", "list", {
            help: "Only issues with all of these labels are picked up.",
        }),
        field(["intake", "sort"], "Sort", "select", {
            options: ["", ...INTAKE_SORTS],
        }),
    ]),
    keyGroup("triage", [
        field(["triage", "enabled"], "Triage issues", "checkbox"),
    ]),
    keyGroup(
        "labels",
        TRIAGE_ROLES.map((role) =>
            field(["labels", role], role, "text", { placeholder: role }),
        ),
        {
            help: "The label each triage role uses. Empty uses the role's name.",
        },
    ),
    keyGroup("limits", [
        field(
            ["limits", "sessionTimeoutMinutes", "edit"],
            "Edit session minutes",
            "number",
            {
                placeholder: "60",
            },
        ),
        field(
            ["limits", "sessionTimeoutMinutes", "readOnly"],
            "Read-only session minutes",
            "number",
            {
                placeholder: "15",
            },
        ),
        field(["limits", "maxBudgetUsd"], "Max budget (USD)", "number"),
        field(
            ["limits", "implementationAttempts"],
            "Implementation attempts",
            "number",
            {
                placeholder: "3",
            },
        ),
        field(["limits", "reviewRounds"], "Review rounds (max 20)", "number", {
            placeholder: "5",
        }),
        field(["limits", "verificationFixes"], "Verification fixes", "number", {
            placeholder: "5",
        }),
    ]),
    keyGroup("skills", [field(["skills", "dir"], "Skills directory", "text")]),
    keyGroup("history", [
        field(["history", "autoCleanup"], "Clean up old runs", "checkbox"),
        field(["history", "keep"], "Runs to keep", "number", {
            placeholder: "20",
        }),
    ]),
];

/** Each field's display value for the document as it reads now. */
export const displayOf = (spec: FieldSpec, value: unknown): FieldDisplay => {
    if (spec.kind === "checkbox") return value === true;
    if (spec.kind === "list")
        return Array.isArray(value) ? value.join(", ") : "";
    return value === undefined || value === null ? "" : String(value);
};

/** The value a display value writes into the document; `undefined` removes the key. */
export const toDocumentValue = (
    spec: FieldSpec,
    display: FieldDisplay,
): unknown => {
    if (spec.kind === "checkbox") {
        const on = display === true;
        return spec.unsetWhenFalse === true && !on ? undefined : on;
    }
    const text = typeof display === "string" ? display.trim() : "";
    if (text === "") return undefined;
    if (spec.kind === "number")
        return /^\d+(\.\d+)?$/.test(text) ? Number(text) : text;
    if (spec.kind === "list") {
        const items = text
            .split(",")
            .map((item) => item.trim())
            .filter((item) => item !== "");
        return items.length > 0 ? items : undefined;
    }
    return text;
};

/** Writes one field's display value into the draft and returns the new text. */
export const applyField = (
    text: string,
    spec: FieldSpec,
    display: FieldDisplay,
): string => writeAt(text, spec.path, toDocumentValue(spec, display));

export type RoleDisplay = {
    /** Empty when the role inherits. */
    readonly harness: string;
    readonly model: string;
    readonly effort: string;
};

const stringOf = (value: unknown): string | undefined =>
    typeof value === "string" && value !== "" ? value : undefined;

const recordOf = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

/** One role's own setting as the row shows it. */
export const roleDisplay = (text: string, role: string): RoleDisplay => {
    const setting = readAt(text, ["roles", role]);
    if (typeof setting === "string")
        return { harness: setting, model: "", effort: "" };
    const own = recordOf(setting);
    return {
        harness: stringOf(own.harness) ?? "",
        model: stringOf(own.model) ?? "",
        effort: stringOf(own.effort) ?? "",
    };
};

/**
 * Writes one role row. Keeps the map shape when the role already is one, so
 * its comments stay. An empty harness removes the role, which then inherits.
 */
export const applyRole = (
    text: string,
    role: string,
    display: RoleDisplay,
): string => {
    const path = ["roles", role];
    if (display.harness === "") return writeAt(text, path, undefined);
    const existing = readAt(text, path);
    const model = display.model.trim() || undefined;
    const effort = display.effort.trim() || undefined;
    if (existing !== null && typeof existing === "object") {
        let next = writeAt(text, [...path, "harness"], display.harness);
        next = writeAt(next, [...path, "model"], model);
        return writeAt(next, [...path, "effort"], effort);
    }
    if (model === undefined && effort === undefined)
        return writeAt(text, path, display.harness);
    return writeAt(text, path, {
        harness: display.harness,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
    });
};

/** Where a role's effective assignment came from. */
export type RoleSource =
    | "role"
    | "reviewer"
    | "default"
    | "implementer"
    | "built-in";

export type ResolvedRole = {
    readonly harness: string;
    readonly model?: string;
    readonly effort?: string;
    readonly source: RoleSource;
};

/**
 * What each role runs on, given the configuration as it reads now. This mirrors
 * `resolveRoleAssignments` in `src/harness/app/roles.ts`: a role uses its own
 * setting, then roles.reviewer for the two reviewers, then roles.default, then
 * the built-in harness. The fixer follows the implementer unless it has a setting.
 */
export const resolveRoles = (
    configuration: unknown,
): Record<string, ResolvedRole> => {
    const root = recordOf(configuration);
    const roles = recordOf(root.roles);
    const harnesses = recordOf(root.harnesses);
    const assign = (setting: unknown, source: RoleSource): ResolvedRole => {
        const isName = typeof setting === "string";
        const own = isName ? {} : recordOf(setting);
        const harness = isName
            ? setting
            : (stringOf(own.harness) ?? DEFAULT_HARNESS);
        const defaults = recordOf(harnesses[harness]);
        const model = stringOf(own.model) ?? stringOf(defaults.model);
        const effort = stringOf(own.effort) ?? stringOf(defaults.effort);
        return {
            harness,
            source,
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
        };
    };
    const fallback = roles.default;
    const fallbackSource: RoleSource =
        fallback === undefined ? "built-in" : "default";
    const resolved: Record<string, ResolvedRole> = {};
    for (const role of HARNESS_ROLES) {
        if (role === "fixer") continue;
        if (roles[role] !== undefined)
            resolved[role] = assign(roles[role], "role");
        else if (REVIEWER_ROLES.includes(role) && roles.reviewer !== undefined)
            resolved[role] = assign(roles.reviewer, "reviewer");
        else
            resolved[role] = assign(
                fallback ?? DEFAULT_HARNESS,
                fallbackSource,
            );
    }
    resolved.fixer =
        roles.fixer === undefined
            ? { ...resolved.implementer!, source: "implementer" }
            : assign(roles.fixer, "role");
    return resolved;
};

/** The roles that take a shared assignment's harness (not their own). */
export const inheritors = (
    resolved: Readonly<Record<string, ResolvedRole>>,
    source: RoleSource,
): string[] =>
    HARNESS_ROLES.filter((role) => resolved[role]?.source === source);

/** The line the form shows when a repository's concurrency exceeds the global cap. */
export const capNote = (
    concurrency: number,
    maxIssuesInFlight: number,
): string | undefined =>
    concurrency > maxIssuesInFlight
        ? `Effective concurrency is ${maxIssuesInFlight}: maxIssuesInFlight in config.yaml caps every repository.`
        : undefined;

/** The id a field's input element carries, so a problem can link to it. */
export const fieldDomId = (id: string): string => `field-${id}`;

/** The field a diagnostic's message names by its leading key path, if any. */
export const diagnosticField = (message: string): string | undefined => {
    const colon = message.indexOf(": ");
    const prefix = colon > 0 ? message.slice(0, colon) : "";
    return /^[\w.-]+$/.test(prefix) ? prefix.split(".").join("/") : undefined;
};