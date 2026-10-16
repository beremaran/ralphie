import { useState } from "react";
import { useParams } from "@tanstack/react-router";
import { ConfigDraftEditor } from "./draft-editor.tsx";

type Tab = "form" | "raw";

const tabClass = (selected: boolean): string =>
    `border-b-2 px-1 pb-2 ${selected ? "border-foreground" : "border-transparent"}`;

/** One settings page: a heading, the Form and Raw tabs, and the active tab's panel. */
const SettingsPage = ({
    file,
    title,
}: {
    readonly file: string;
    readonly title: string;
}) => {
    const [tab, setTab] = useState<Tab>("raw");
    const [focusField, setFocusField] = useState<string>();
    const showField = (id: string) => {
        setFocusField(id);
        setTab("form");
    };
    return (
        <section className="p-8">
            <h1 className="text-2xl font-semibold">{title}</h1>
            <div
                role="tablist"
                aria-label="Settings editor"
                className="mt-4 flex gap-4"
            >
                <button
                    role="tab"
                    type="button"
                    aria-selected={tab === "form"}
                    className={tabClass(tab === "form")}
                    onClick={() => setTab("form")}
                >
                    Form
                </button>
                <button
                    role="tab"
                    type="button"
                    aria-selected={tab === "raw"}
                    className={tabClass(tab === "raw")}
                    onClick={() => setTab("raw")}
                >
                    Raw
                </button>
            </div>
            <ConfigDraftEditor
                file={file}
                title={title}
                tab={tab}
                focusField={focusField}
                onShowField={showField}
            />
        </section>
    );
};

/** `/settings`: the global `config.yaml`. */
export const GlobalSettingsRoute = () => (
    <SettingsPage file="config" title="Global settings" />
);

/** `/repos/$owner/$repo/settings`: that repository's `repos/<owner>/<repo>.yaml`. */
export const RepositorySettingsRoute = () => {
    const { owner = "", repo = "" } = useParams({ strict: false });
    return (
        <SettingsPage
            file={`repos/${owner}/${repo}`}
            title="Repository settings"
        />
    );
};