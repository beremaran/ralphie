import { createRoot } from "react-dom/client";

const root = document.getElementById("root");
if (root === null) throw new Error("Missing application root.");
createRoot(root).render(
    <main className="min-h-screen bg-background p-8 text-foreground">
        <h1 className="text-2xl font-semibold">Ralphie</h1>
        <p>Your repositories and runs will appear here.</p>
    </main>,
);