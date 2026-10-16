import { QueryClient } from "@tanstack/react-query";
import { createBrowserHistory } from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
// Transcript markdown: KaTeX for the math plugin, Streamdown's block animations.
import "katex/dist/katex.min.css";
import "streamdown/styles.css";
import { App } from "./app/app.tsx";
import { createAppRouter } from "./app/router.tsx";
import { createLiveClient } from "./live/client.ts";

const root = document.getElementById("root");
if (root === null) throw new Error("Missing application root.");

const queryClient = new QueryClient();
const router = createAppRouter({
    history: createBrowserHistory(),
    queryClient,
});
const live = createLiveClient({ queryClient });
createRoot(root).render(
    <App router={router} queryClient={queryClient} live={live} />,
);