import { QueryClient } from "@tanstack/react-query";
import { createBrowserHistory } from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import { App } from "./app/app.tsx";
import { createAppRouter } from "./app/router.tsx";

const root = document.getElementById("root");
if (root === null) throw new Error("Missing application root.");

const queryClient = new QueryClient();
const router = createAppRouter({
    history: createBrowserHistory(),
    queryClient,
});
createRoot(root).render(<App router={router} queryClient={queryClient} />);