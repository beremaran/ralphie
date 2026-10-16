import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { RepositoryTitle } from "./untrack-repository.tsx";

type Tab = "run" | "history" | "settings";

const tabs = [
    { label: "Run", tab: "run", to: "/repos/$owner/$repo" },
    { label: "History", tab: "history", to: "/repos/$owner/$repo/history" },
    { label: "Settings", tab: "settings", to: "/repos/$owner/$repo/settings" },
] as const;

/** Issue URLs under a repository stay on the Run tab, so only history and settings are named. */
const activeTab = (pathname: string): Tab => {
    const section = pathname.split("/")[4];
    return section === "history" || section === "settings" ? section : "run";
};

/** Header and Run/History/Settings tabs for one repository. */
export const RepositoryLayout = () => {
    const pathname = useRouterState({
        select: (state) => state.location.pathname,
    });
    const [, , owner = "", repo = ""] = pathname.split("/");
    const active = activeTab(pathname);
    return (
        <div className="flex h-full min-h-0 flex-col">
            <header className="shrink-0 border-b px-6">
                <RepositoryTitle repository={`${owner}/${repo}`}>
                    <nav
                        aria-label="Repository tabs"
                        className="flex self-stretch gap-1"
                    >
                        {tabs.map((tab) => (
                            <Link
                                key={tab.tab}
                                className="flex items-center border-b-2 border-transparent px-3 text-muted-foreground hover:text-foreground aria-[current=page]:border-foreground aria-[current=page]:text-foreground"
                                to={tab.to}
                                params={{ owner, repo }}
                                aria-current={
                                    active === tab.tab ? "page" : undefined
                                }
                            >
                                {tab.label}
                            </Link>
                        ))}
                    </nav>
                </RepositoryTitle>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto">
                <Outlet />
            </div>
        </div>
    );
};