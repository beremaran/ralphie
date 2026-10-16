import { Link } from "@tanstack/react-router";

const Placeholder = ({ children }: { children: string }) => (
    <p className="text-muted-foreground">{children}</p>
);

export const HomePage = () => (
    <section className="p-8">
        <h1 className="text-2xl font-semibold">No repositories tracked yet.</h1>
        <p className="mt-2">
            <Link className="underline" to="/repos/new">
                Add a repository
            </Link>{" "}
            to start a run.
        </p>
    </section>
);

export const AddRepositoryPage = () => (
    <section className="p-8">
        <h1 className="text-2xl font-semibold">Add a repository</h1>
        <Placeholder>Adding repositories arrives in a later slice.</Placeholder>
    </section>
);

export const RunTab = () => (
    <Placeholder>Runs arrive in a later slice.</Placeholder>
);

export const HistoryTab = () => (
    <Placeholder>History arrives in a later slice.</Placeholder>
);

export const PastRunPage = () => (
    <Placeholder>Past runs arrive in a later slice.</Placeholder>
);

export const NotFoundPage = () => (
    <section className="p-8">
        <h1 className="text-2xl font-semibold">Page not found</h1>
        <p className="mt-2">
            <Link className="underline" to="/">
                Go to Ralphie
            </Link>
        </p>
    </section>
);