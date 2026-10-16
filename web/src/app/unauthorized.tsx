export const UnauthorizedView = () => (
    <main className="mx-auto max-w-xl p-8">
        <h1 className="text-2xl font-semibold">Connect to Ralphie</h1>
        <p className="mt-4">
            Open the launch URL printed in the terminal to connect to Ralphie.
            Each launch prints a new URL, so reopen it after restarting{" "}
            <code>ralphie run</code>.
        </p>
    </main>
);