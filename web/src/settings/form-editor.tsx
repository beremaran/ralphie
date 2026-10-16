import { useEffect, useMemo, useState } from "react";
import { useForm } from "@tanstack/react-form";
import { loadConfigDocument } from "../api/config.ts";
import { parseProblem, readAt } from "./document.ts";
import type { ConfigDraft } from "./draft-editor.tsx";
import { scopeLabel } from "./changes.ts";
import {
    applyField,
    applyRole,
    capNote,
    DEFAULT_MAX_ISSUES_IN_FLIGHT,
    displayOf,
    diagnosticField,
    fieldDomId,
    formGroups,
    HARNESS_NAMES,
    inheritors,
    resolveRoles,
    roleDisplay,
    scopeOf,
    type FieldDisplay,
    type FieldSpec,
    type FormGroup,
    type ResolvedRole,
    type RoleDisplay,
    type RoleSource,
} from "./form-model.ts";

/** Where the Form tab's field values come from, as TanStack Form names them. */
const roleFieldName = (role: string, key: keyof RoleDisplay): string =>
    `role:${role}:${key}`;

const SOURCE_LABEL: Readonly<Record<RoleSource, string>> = {
    role: "its own setting",
    reviewer: "roles.reviewer",
    default: "roles.default",
    implementer: "the implementer",
    "built-in": "the built-in default",
};

/** The Form tab: every key grouped by its top-level key, edited in place through the draft. */
export const FormPanel = ({
    draft,
    focusField,
}: {
    readonly draft: ConfigDraft;
    readonly focusField: string | undefined;
}) => {
    const problem = parseProblem(draft.text);
    if (problem !== undefined)
        return (
            <p role="alert" className="text-destructive">
                The YAML does not parse, so the form cannot show it. Fix it in
                the Raw tab first. {problem}
            </p>
        );
    return <FormFields draft={draft} focusField={focusField} />;
};

const FormFields = ({
    draft,
    focusField,
}: {
    readonly draft: ConfigDraft;
    readonly focusField: string | undefined;
}) => {
    const file = draft.file === "config" ? "config" : "repository";
    const groups = useMemo(() => formGroups(file), [file]);
    // Values start from the text as it stands when the tab opens. Edits go
    // through `draft.update`, so the text stays the single source of truth.
    const [initial] = useState(() => initialValues(draft.text, groups));
    const form = useFieldForm(initial);
    const globalCap = useGlobalCap(file === "repository");

    useEffect(() => {
        if (focusField === undefined) return;
        document.getElementById(fieldDomId(focusField))?.focus();
    }, [focusField]);

    const resolved = resolveRoles(readAt(draft.text, []));

    return (
        <div className="space-y-8">
            {groups.map((group) => (
                <fieldset
                    key={group.id}
                    className="space-y-3 border-t pt-4"
                    aria-label={group.title}
                >
                    <legend className="text-lg font-semibold">
                        {group.title}
                    </legend>
                    {group.help !== undefined && (
                        <p className="text-sm text-muted-foreground">
                            {group.help}
                        </p>
                    )}
                    {group.fields.map((spec) => (
                        <FieldRow
                            key={spec.id}
                            spec={spec}
                            draft={draft}
                            form={form}
                            note={
                                spec.id === "concurrency" &&
                                globalCap !== undefined
                                    ? capNote(
                                          Number(
                                              readAt(draft.text, [
                                                  "concurrency",
                                              ]) ?? 1,
                                          ),
                                          globalCap,
                                      )
                                    : undefined
                            }
                        />
                    ))}
                    {group.roles?.map((row) => (
                        <RoleRow
                            key={row.role}
                            role={row.role}
                            shared={row.shared}
                            draft={draft}
                            form={form}
                            resolved={resolved}
                        />
                    ))}
                </fieldset>
            ))}
        </div>
    );
};

const initialValues = (
    text: string,
    groups: ReadonlyArray<FormGroup>,
): Record<string, FieldDisplay> => {
    const values: Record<string, FieldDisplay> = {};
    for (const group of groups) {
        for (const spec of group.fields)
            values[spec.id] = displayOf(spec, readAt(text, spec.path));
        for (const row of group.roles ?? []) {
            const display = roleDisplay(text, row.role);
            values[roleFieldName(row.role, "harness")] = display.harness;
            values[roleFieldName(row.role, "model")] = display.model;
            values[roleFieldName(row.role, "effort")] = display.effort;
        }
    }
    return values;
};

/** The global `maxIssuesInFlight` a repository's concurrency is capped by. */
const useGlobalCap = (enabled: boolean): number | undefined => {
    const [cap, setCap] = useState<number>();
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        loadConfigDocument("config")
            .then((loaded) => {
                const value = readAt(loaded.text, ["maxIssuesInFlight"]);
                if (active)
                    setCap(
                        typeof value === "number"
                            ? value
                            : DEFAULT_MAX_ISSUES_IN_FLIGHT,
                    );
            })
            .catch(() => {
                if (active) setCap(DEFAULT_MAX_ISSUES_IN_FLIGHT);
            });
        return () => {
            active = false;
        };
    }, [enabled]);
    return cap;
};

/** The Form tab's TanStack form over display values, keyed by field id. */
const useFieldForm = (defaultValues: Record<string, FieldDisplay>) =>
    useForm({ defaultValues, onSubmit: () => undefined });

type Form = ReturnType<typeof useFieldForm>;

const FieldRow = ({
    spec,
    draft,
    form,
    note,
}: {
    readonly spec: FieldSpec;
    readonly draft: ConfigDraft;
    readonly form: Form;
    readonly note: string | undefined;
}) => {
    const problems = draft.diagnostics.filter(
        (diagnostic) => diagnosticField(diagnostic.message) === spec.id,
    );
    const commit = (display: FieldDisplay) => {
        form.setFieldValue(spec.id, display);
        draft.update((text) => applyField(text, spec, display));
    };
    const id = fieldDomId(spec.id);
    return (
        <div className="space-y-1">
            <form.Field name={spec.id}>
                {(field) => (
                    <div className="flex flex-wrap items-center gap-3">
                        {spec.kind === "checkbox" ? (
                            <input
                                id={id}
                                type="checkbox"
                                checked={field.state.value === true}
                                onChange={(event) =>
                                    commit(event.target.checked)
                                }
                            />
                        ) : spec.kind === "select" ? (
                            <select
                                id={id}
                                className="rounded border px-2 py-1"
                                value={String(field.state.value ?? "")}
                                onChange={(event) => commit(event.target.value)}
                            >
                                {(spec.options ?? []).map((option) => (
                                    <option key={option} value={option}>
                                        {option === "" ? "Unset" : option}
                                    </option>
                                ))}
                            </select>
                        ) : (
                            <input
                                id={id}
                                type="text"
                                className="w-72 rounded border px-2 py-1"
                                value={String(field.state.value ?? "")}
                                placeholder={spec.placeholder}
                                onChange={(event) => commit(event.target.value)}
                            />
                        )}
                        <label htmlFor={id} className="font-medium">
                            {spec.label}
                        </label>
                    </div>
                )}
            </form.Field>
            {spec.help !== undefined && (
                <p className="text-sm text-muted-foreground">{spec.help}</p>
            )}
            <p className="text-xs text-muted-foreground">
                {scopeLabel(scopeOf(spec.path))}
            </p>
            {note !== undefined && <p className="text-sm">{note}</p>}
            {problems.map((problem, index) => (
                <p key={index} className="text-sm text-destructive">
                    {problem.message}
                </p>
            ))}
        </div>
    );
};

const SHARED_TITLE: Readonly<Record<string, string>> = {
    default: "Default",
    reviewer: "Reviewer",
};

const SHARED_SUBTITLE: Readonly<Record<string, string>> = {
    default: "Shared assignment",
    reviewer: "Shared assignment for both reviewers",
};

/** The harness, model and effort of one resolved assignment, as one line. */
const describe = (assignment: ResolvedRole): string =>
    [assignment.harness, assignment.model, assignment.effort]
        .filter((part) => part !== undefined)
        .join(" · ");

const RoleRow = ({
    role,
    shared,
    draft,
    form,
    resolved,
}: {
    readonly role: string;
    readonly shared: boolean;
    readonly draft: ConfigDraft;
    readonly form: Form;
    readonly resolved: Readonly<Record<string, ResolvedRole>>;
}) => {
    const own = roleDisplay(draft.text, role);
    const effective = resolved[role];
    const commit = (key: keyof RoleDisplay, value: string) => {
        form.setFieldValue(roleFieldName(role, key), value);
        draft.update((text) => applyRole(text, role, { ...own, [key]: value }));
    };
    return (
        <div className="space-y-1 rounded border p-3">
            <p className="font-medium">
                {shared ? SHARED_TITLE[role] : role}
                {shared && (
                    <span className="ml-2 text-sm font-normal text-muted-foreground">
                        {SHARED_SUBTITLE[role]}
                    </span>
                )}
            </p>
            {shared && (
                <p className="text-sm text-muted-foreground">
                    Inherited by{" "}
                    {inheritors(resolved, role as RoleSource).join(", ") ||
                        "no role"}
                    {role === "default"
                        ? " unless the role has its own assignment."
                        : " when they have no assignment of their own."}
                </p>
            )}
            <RoleInputs
                role={role}
                shared={shared}
                form={form}
                inheriting={own.harness === ""}
                effective={effective}
                commit={commit}
            />
            {own.harness === "" && effective !== undefined && (
                <p className="text-sm text-muted-foreground">
                    Runs on {describe(effective)}, from{" "}
                    {SOURCE_LABEL[effective.source]}.
                </p>
            )}
            <RoleProblems role={role} draft={draft} />
        </div>
    );
};

const emptyHarnessLabel = (role: string, shared: boolean): string => {
    if (!shared) return "Inherit";
    return role === "default" ? "Built-in default" : "Inherit roles.default";
};

/** The harness select, and the model and effort inputs that a harness enables. */
const RoleInputs = ({
    role,
    shared,
    form,
    inheriting,
    effective,
    commit,
}: {
    readonly role: string;
    readonly shared: boolean;
    readonly form: Form;
    readonly inheriting: boolean;
    readonly effective: ResolvedRole | undefined;
    readonly commit: (key: keyof RoleDisplay, value: string) => void;
}) => (
    <div className="flex flex-wrap gap-3">
        <form.Field name={roleFieldName(role, "harness")}>
            {(field) => (
                <select
                    id={`role-${role}-harness`}
                    aria-label={`${role} harness`}
                    className="rounded border px-2 py-1"
                    value={String(field.state.value ?? "")}
                    onChange={(event) => commit("harness", event.target.value)}
                >
                    <option value="">{emptyHarnessLabel(role, shared)}</option>
                    {HARNESS_NAMES.map((name) => (
                        <option key={name} value={name}>
                            {name}
                        </option>
                    ))}
                </select>
            )}
        </form.Field>
        <form.Field name={roleFieldName(role, "model")}>
            {(field) => (
                <input
                    aria-label={`${role} model`}
                    className="w-48 rounded border px-2 py-1"
                    disabled={inheriting}
                    placeholder={effective?.model ?? "Harness default"}
                    value={String(field.state.value ?? "")}
                    onChange={(event) => commit("model", event.target.value)}
                />
            )}
        </form.Field>
        <form.Field name={roleFieldName(role, "effort")}>
            {(field) => (
                <input
                    aria-label={`${role} effort`}
                    className="w-32 rounded border px-2 py-1"
                    disabled={inheriting}
                    placeholder={effective?.effort ?? "Harness default"}
                    value={String(field.state.value ?? "")}
                    onChange={(event) => commit("effort", event.target.value)}
                />
            )}
        </form.Field>
    </div>
);

const RoleProblems = ({
    role,
    draft,
}: {
    readonly role: string;
    readonly draft: ConfigDraft;
}) => (
    <>
        {draft.diagnostics
            .filter((diagnostic) =>
                diagnostic.message.startsWith(`roles.${role}`),
            )
            .map((diagnostic, index) => (
                <p key={index} className="text-sm text-destructive">
                    {diagnostic.message}
                </p>
            ))}
    </>
);