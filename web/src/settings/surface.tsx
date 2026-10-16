import { createContext, lazy, type ComponentType } from "react";
import type { DiagnosticMarker } from "./changes.ts";

/** What the raw editor needs from a text surface. Monaco is the production one; tests inject a fake. */
export type ConfigSurfaceProps = {
    readonly file: string;
    readonly label: string;
    readonly value: string;
    readonly markers: ReadonlyArray<DiagnosticMarker>;
    readonly onChange: (text: string) => void;
};

const MonacoConfigSurface = lazy(() =>
    import("./monaco-surface.tsx").then((module) => ({
        default: module.MonacoConfigSurface,
    })),
);

/** Monaco is loaded on first render of the raw editor, never with the shell. */
export const ConfigSurfaceContext =
    createContext<ComponentType<ConfigSurfaceProps>>(MonacoConfigSurface);