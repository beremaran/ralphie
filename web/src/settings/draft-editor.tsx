import { useEffect, useState, type ReactNode } from "react";
import {
    loadConfigDocument,
    saveConfigText,
    validateConfigText,
    type ConfigChange,
    type ConfigDiagnostic,
    type ConfigDocument,
    type ConfigFile,
    type ConfigValidation,
} from "../api/config.ts";
import { changesWorkspace, lineDiff, scopeLabel } from "./changes.ts";
import { diagnosticField } from "./form-model.ts";
import { FormPanel } from "./form-editor.tsx";
import { RawPanel } from "./raw-editor.tsx";

/** Quiet period after the last keystroke before the draft is validated. */
const VALIDATE_DELAY_MS = 300;

const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

type Validation = {
    readonly text: string;
    readonly result: ConfigValidation;
};

/** The shared draft both tabs edit. The Form and Raw tabs read `text` and write it through `update`. */
export type ConfigDraft = {
    readonly file: ConfigFile;
    readonly text: string;
    readonly diagnostics: ReadonlyArray<ConfigDiagnostic>;
    /** Applies one edit to the latest text; the form and the raw surface both use it. */
    readonly update: (edit: (text: string) => string) => void;
    /** Switches to the Form tab and focuses the field with this id. */
    readonly showField: (id: string) => void;
};

/**
 * Loads one config document and keeps its draft across the Form and Raw tabs,
 * so switching tabs never loses an unsaved edit.
 */
export const ConfigDraftEditor = ({
    file,
    title,
    tab,
    focusField,
    onShowField,
}: {
    readonly file: ConfigFile;
    readonly title: string;
    readonly tab: "form" | "raw";
    readonly focusField: string | undefined;
    readonly onShowField: (id: string) => void;
}) => {
    const [document, setDocument] = useState<ConfigDocument>();
    const [saved, setSaved] = useState<ReadonlyArray<ConfigChange>>();
    const [failure, setFailure] = useState<string>();
    const [loadToken, setLoadToken] = useState(0);

    useEffect(() => {
        let active = true;
        setDocument(undefined);
        setFailure(undefined);
        loadConfigDocument(file)
            .then((loaded) => {
                if (active) setDocument(loaded);
            })
            .catch((error: unknown) => {
                if (active) setFailure(messageOf(error));
            });
        return () => {
            active = false;
        };
    }, [file, loadToken]);

    if (failure !== undefined)
        return (
            <p role="alert" className="p-8 text-destructive">
                {failure}
            </p>
        );
    if (document === undefined)
        return (
            <p role="status" className="p-8">
                Loading configuration…
            </p>
        );
    return (
        <DraftWorkspace
            key={`${document.file}:${document.etag}`}
            document={document}
            title={title}
            tab={tab}
            focusField={focusField}
            onShowField={onShowField}
            saved={saved}
            onSaved={(next, changes) => {
                setSaved(changes);
                setDocument(next);
            }}
            onReload={() => {
                setSaved(undefined);
                setLoadToken((token) => token + 1);
            }}
        />
    );
};

const DraftWorkspace = ({
    document,
    title,
    tab,
    focusField,
    onShowField,
    saved,
    onSaved,
    onReload,
}: {
    readonly document: ConfigDocument;
    readonly title: string;
    readonly tab: "form" | "raw";
    readonly focusField: string | undefined;
    readonly onShowField: (id: string) => void;
    readonly saved: ReadonlyArray<ConfigChange> | undefined;
    readonly onSaved: (
        document: ConfigDocument,
        changes: ReadonlyArray<ConfigChange>,
    ) => void;
    readonly onReload: () => void;
}) => {
    const [text, setText] = useState(document.text);
    const [validation, setValidation] = useState<Validation>();
    const [validationFailure, setValidationFailure] = useState<string>();
    const [reviewing, setReviewing] = useState(false);
    const [saving, setSaving] = useState(false);
    const [conflict, setConflict] = useState(false);
    const [saveFailure, setSaveFailure] = useState<string>();

    useEffect(() => {
        let active = true;
        const timer = setTimeout(() => {
            validateConfigText(document.file, text)
                .then((result) => {
                    if (!active) return;
                    setValidation({ text, result });
                    setValidationFailure(undefined);
                })
                .catch((error: unknown) => {
                    if (active) setValidationFailure(messageOf(error));
                });
        }, VALIDATE_DELAY_MS);
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [document.file, text]);

    const dirty = text !== document.text;
    const current =
        validation !== undefined && validation.text === text
            ? validation.result
            : undefined;
    const diagnostics: ReadonlyArray<ConfigDiagnostic> =
        current?.diagnostics ?? [];
    const canReview =
        dirty && current !== undefined && current.valid && !conflict && !saving;

    const save = async () => {
        setSaving(true);
        setSaveFailure(undefined);
        try {
            const result = await saveConfigText(document, text);
            if (result.kind === "saved") {
                onSaved(result.document, result.changes);
                return;
            }
            setReviewing(false);
            if (result.kind === "conflict") setConflict(true);
            else
                setValidation({
                    text,
                    result: {
                        valid: false,
                        diagnostics: result.diagnostics,
                        changes: result.changes,
                    },
                });
        } catch (error) {
            setSaveFailure(messageOf(error));
        } finally {
            setSaving(false);
        }
    };

    const draft: ConfigDraft = {
        file: document.file,
        text,
        diagnostics,
        update: (edit) => setText((previous) => edit(previous)),
        showField: onShowField,
    };

    return (
        <div className="p-8">
            <div className="mt-4 flex items-center justify-between gap-4">
                <p className="text-sm text-muted-foreground" role="status">
                    {statusText(
                        dirty,
                        current !== undefined ||
                            validationFailure !== undefined,
                    )}
                </p>
                <button
                    type="button"
                    className="rounded border px-3 py-1 disabled:opacity-50"
                    disabled={!canReview}
                    onClick={() => setReviewing(true)}
                >
                    Review and save
                </button>
            </div>
            {conflict && (
                <div role="alert" className="mt-4 rounded border p-3">
                    <p>
                        The document changed since it was loaded. Reloading
                        replaces your unsaved edits.
                    </p>
                    <button
                        type="button"
                        className="mt-2 underline"
                        onClick={onReload}
                    >
                        Reload
                    </button>
                </div>
            )}
            {saved !== undefined && <SavedNotice changes={saved} />}
            {validationFailure !== undefined && (
                <p role="alert" className="mt-4 text-destructive">
                    {validationFailure}
                </p>
            )}
            <div className="mt-4">
                {tab === "form" ? (
                    <FormPanel draft={draft} focusField={focusField} />
                ) : (
                    <RawPanel draft={draft} title={title} />
                )}
            </div>
            <ProblemList diagnostics={diagnostics} onShowField={onShowField} />
            {reviewing && current !== undefined && (
                <ReviewDialog
                    before={document.text}
                    after={text}
                    changes={current.changes}
                    saving={saving}
                    failure={saveFailure}
                    onCancel={() => setReviewing(false)}
                    onConfirm={save}
                />
            )}
        </div>
    );
};

/** The status line: whether the draft differs from the saved text, and whether its check is pending. */
const statusText = (dirty: boolean, checked: boolean): string => {
    if (!dirty) return "No unsaved changes";
    return checked ? "Unsaved changes" : "Unsaved changes · Checking…";
};

const ProblemList = ({
    diagnostics,
    onShowField,
}: {
    readonly diagnostics: ReadonlyArray<ConfigDiagnostic>;
    readonly onShowField: (id: string) => void;
}) =>
    diagnostics.length === 0 ? null : (
        <ul
            aria-label="Configuration problems"
            className="mt-4 space-y-1 text-destructive"
        >
            {diagnostics.map((diagnostic, index) => (
                <li key={index}>
                    {diagnostic.message}
                    <ProblemLink
                        message={diagnostic.message}
                        onShowField={onShowField}
                    />
                </li>
            ))}
        </ul>
    );

/** Problems about an unverified harness's `experimental` key link to its toggle. */
const ProblemLink = ({
    message,
    onShowField,
}: {
    readonly message: string;
    readonly onShowField: (id: string) => void;
}): ReactNode => {
    const id = diagnosticField(message);
    if (id === undefined || !id.endsWith("/experimental")) return null;
    return (
        <button
            type="button"
            className="ml-2 underline"
            onClick={() => onShowField(id)}
        >
            Turn on experimental for {id.split("/")[1]} in the form
        </button>
    );
};

const SavedNotice = ({ changes }: { changes: ReadonlyArray<ConfigChange> }) => (
    <div role="status" className="mt-4 rounded border p-3">
        <p>Saved.</p>
        <ChangeList changes={changes} />
    </div>
);

const ChangeList = ({ changes }: { changes: ReadonlyArray<ConfigChange> }) =>
    changes.length === 0 ? (
        <p className="text-muted-foreground">No settings changed.</p>
    ) : (
        <ul className="mt-2 space-y-1">
            {changes.map((change) => (
                <li key={change.path}>
                    <code>{change.path}</code>: {scopeLabel(change.scope)}
                </li>
            ))}
        </ul>
    );

const diffPrefix = (kind: "same" | "added" | "removed"): string =>
    kind === "added" ? "+ " : kind === "removed" ? "- " : "  ";

const ReviewDialog = ({
    before,
    after,
    changes,
    saving,
    failure,
    onCancel,
    onConfirm,
}: {
    readonly before: string;
    readonly after: string;
    readonly changes: ReadonlyArray<ConfigChange>;
    readonly saving: boolean;
    readonly failure: string | undefined;
    readonly onCancel: () => void;
    readonly onConfirm: () => void;
}) => (
    <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-title"
        className="mt-4 rounded border p-4"
    >
        <h2 id="review-title" className="text-lg font-semibold">
            Review changes
        </h2>
        {changesWorkspace(changes) && (
            <p role="alert" className="mt-2 text-destructive">
                Ralphie deletes run directories under the workspace. Check that
                the new path is dedicated to Ralphie before saving.
            </p>
        )}
        <ChangeList changes={changes} />
        <pre aria-label="Diff" className="mt-3 max-h-80 overflow-auto text-sm">
            {lineDiff(before, after).map((line, index) => (
                <div
                    key={index}
                    className={
                        line.kind === "added"
                            ? "text-emerald-300"
                            : line.kind === "removed"
                              ? "text-destructive line-through"
                              : undefined
                    }
                >
                    {diffPrefix(line.kind)}
                    {line.text}
                </div>
            ))}
        </pre>
        {failure !== undefined && (
            <p role="alert" className="mt-2 text-destructive">
                {failure}
            </p>
        )}
        <div className="mt-3 flex gap-3">
            <button
                type="button"
                className="rounded border px-3 py-1"
                disabled={saving}
                onClick={onConfirm}
            >
                Save changes
            </button>
            <button
                type="button"
                className="rounded border px-3 py-1"
                disabled={saving}
                onClick={onCancel}
            >
                Cancel
            </button>
        </div>
    </div>
);