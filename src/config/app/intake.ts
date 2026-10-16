import type { IssueFilters } from "../../github/domain.ts";
import { intakeOrdering, type RepositorySettings } from "../settings.ts";

/** The same discovery contract for a drain, a server run and queue preview. */
export const agentReadyLabels = (
    settings: RepositorySettings,
): ReadonlyArray<string> => [
    ...new Set([
        settings.labels["ready-for-agent"],
        ...settings.intake.requireLabels,
    ]),
];
export const intakeFilters = (settings: RepositorySettings): IssueFilters => ({
    labels: agentReadyLabels(settings),
    ...intakeOrdering(settings.intake.sort),
});