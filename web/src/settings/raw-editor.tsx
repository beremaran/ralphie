import { Suspense, useContext } from "react";
import { diagnosticMarkers } from "./changes.ts";
import type { ConfigDraft } from "./draft-editor.tsx";
import { ConfigSurfaceContext } from "./surface.tsx";

/** The raw YAML tab: the shared draft in the configured text surface. */
export const RawPanel = ({
    draft,
    title,
}: {
    readonly draft: ConfigDraft;
    readonly title: string;
}) => {
    const Surface = useContext(ConfigSurfaceContext);
    return (
        <Suspense fallback={<p role="status">Loading editor…</p>}>
            <Surface
                file={draft.file}
                label={`${title} YAML`}
                value={draft.text}
                markers={diagnosticMarkers(draft.text, draft.diagnostics)}
                onChange={(text) => draft.update(() => text)}
            />
        </Suspense>
    );
};