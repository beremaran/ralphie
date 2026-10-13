import { RalphieError } from "../shared/error.ts";

const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const YAML_FILE = /\.ya?ml$/i;
const REPOSITORY_FILE = /\.yaml$/;

/** One tracked repository: its slug and its file relative to `repos/`. */
export type TrackedRepository = {
    /** The `owner/repo` slug, spelled as the file names it. */
    readonly slug: string;
    /** The file's path relative to `repos/`, `/`-separated. */
    readonly file: string;
};

export type RepositoryDiscovery = {
    readonly tracked: ReadonlyArray<TrackedRepository>;
    /** Slugs (lower-cased) that more than one file claims; none may run. */
    readonly ambiguous: ReadonlySet<string>;
    /** `.yaml`/`.yml` files under `repos/` that are not `<owner>/<repo>.yaml`. */
    readonly stray: ReadonlyArray<string>;
};

const asRepository = (file: string): TrackedRepository | undefined => {
    const segments = file.split("/");
    const [owner, name, ...rest] = segments;
    if (owner === undefined || name === undefined || rest.length > 0) {
        return undefined;
    }
    if (!REPOSITORY_FILE.test(name)) return undefined;
    const repo = name.slice(0, -".yaml".length);
    if (!SAFE_SEGMENT.test(owner) || !SAFE_SEGMENT.test(repo)) {
        return undefined;
    }
    return { slug: `${owner}/${repo}`, file };
};

/**
 * Classify the files found under `repos/`. A repository is tracked exactly
 * when `<owner>/<repo>.yaml` exists; other YAML files are stray, and files
 * that are not YAML are ignored.
 */
export const discoverRepositories = (
    files: ReadonlyArray<string>,
): RepositoryDiscovery => {
    const tracked: TrackedRepository[] = [];
    const stray: string[] = [];
    for (const file of files) {
        const repository = asRepository(file);
        if (repository !== undefined) tracked.push(repository);
        else if (YAML_FILE.test(file)) stray.push(file);
    }
    const counts = new Map<string, number>();
    for (const { slug } of tracked) {
        const key = slug.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const ambiguous = new Set(
        [...counts].flatMap(([key, count]) => (count > 1 ? [key] : [])),
    );
    return { tracked, ambiguous, stray };
};

/** Fail on stray YAML files, which never name a repository. */
export const assertNoStrayFiles = (
    discovery: RepositoryDiscovery,
    repositoriesDirectory: string,
): void => {
    if (discovery.stray.length === 0) return;
    const names = discovery.stray.map((file) => `  ${file}`).join("\n");
    throw new RalphieError({
        message: `Unexpected YAML files in ${repositoriesDirectory}; a repository is tracked by <owner>/<repo>.yaml:\n${names}`,
    });
};

/** The tracked repository named `slug` (case-insensitive), or a clear error. */
export const findTracked = (
    discovery: RepositoryDiscovery,
    slug: string,
    repositoriesDirectory: string,
): TrackedRepository => {
    const wanted = slug.toLowerCase();
    if (discovery.ambiguous.has(wanted)) {
        const files = discovery.tracked
            .filter((entry) => entry.slug.toLowerCase() === wanted)
            .map((entry) => `  ${entry.file}`)
            .join("\n");
        throw new RalphieError({
            message: `Repository ${slug} is tracked by more than one file in ${repositoriesDirectory}, which differ only in case:\n${files}`,
        });
    }
    const match = discovery.tracked.find(
        (entry) => entry.slug.toLowerCase() === wanted,
    );
    if (match === undefined) {
        throw new RalphieError({
            message: `Repository ${slug} is not tracked. Create ${repositoriesDirectory}/${slug}.yaml (an empty file is enough) to track it.`,
        });
    }
    return match;
};