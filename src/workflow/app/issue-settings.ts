import { accessForRole, DEFAULT_SESSION_LIMITS } from "../../agent/sessions.ts";
import type { RoleAssignment } from "../../harness/app/roles.ts";
import type { SessionRequest } from "../../harness/ports.ts";
import type { IssueSettings, WorkflowOptions } from "../ports.ts";

/** How often a stalled run re-reads the settings while it waits for a change. */
export const SETTINGS_POLL_MS = 5_000;

/** The issue-scoped settings a run's options carry, used when no re-read is supplied. */
export const settingsFromOptions = (
    options: WorkflowOptions,
): IssueSettings => ({
    ...(options.merge === undefined ? {} : { merge: options.merge }),
    roles: options.roles,
    ...(options.sessionLimits === undefined
        ? {}
        : { sessionLimits: options.sessionLimits }),
    verificationCommands: options.verificationCommands ?? [],
    ...(options.implementationAttempts === undefined
        ? {}
        : { implementationAttempts: options.implementationAttempts }),
    ...(options.reviewRounds === undefined
        ? {}
        : { reviewRounds: options.reviewRounds }),
    ...(options.verificationFixes === undefined
        ? {}
        : { verificationFixes: options.verificationFixes }),
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Dotted paths of the settings that differ, such as `roles.implementer.model`.
 * Arrays and scalars compare as JSON; an absent key differs from any value.
 */
export const changedSettingKeys = (
    before: unknown,
    after: unknown,
    prefix = "",
): ReadonlyArray<string> => {
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
    if (isPlainObject(before) || isPlainObject(after)) {
        const left = isPlainObject(before) ? before : {};
        const right = isPlainObject(after) ? after : {};
        return [...new Set([...Object.keys(left), ...Object.keys(right)])]
            .sort()
            .flatMap((key) =>
                changedSettingKeys(
                    left[key],
                    right[key],
                    prefix === "" ? key : `${prefix}.${key}`,
                ),
            );
    }
    return [prefix === "" ? "(settings)" : prefix];
};

/** Whether a request's harness, model or effort no longer matches its role's assignment. */
export const assignmentChanged = (
    request: Pick<SessionRequest, "harness" | "model" | "effort">,
    assignment: RoleAssignment,
): boolean =>
    request.harness !== assignment.harness ||
    request.model !== assignment.model ||
    request.effort !== assignment.effort;

/**
 * The request rebuilt for a role's assignment in `settings`. Access follows the
 * current approval unless the request was narrowed to read-only; the time
 * limit and spend cap follow the current session limits.
 */
export const refreshedRequest = <Request extends SessionRequest>(
    request: Request,
    settings: IssueSettings,
): Request => {
    const assignment = settings.roles[request.role];
    const limits = settings.sessionLimits ?? DEFAULT_SESSION_LIMITS;
    const access =
        request.access === "read-only"
            ? "read-only"
            : accessForRole(request.role, assignment.approval);
    const {
        model: _model,
        effort: _effort,
        maxBudgetUsd: _maxBudgetUsd,
        skillsDirectory: _skillsDirectory,
        ...rest
    } = request;
    return {
        ...rest,
        harness: assignment.harness,
        access,
        timeoutMs:
            access === "read-only"
                ? limits.readOnlyTimeoutMs
                : limits.editTimeoutMs,
        ...(assignment.model === undefined ? {} : { model: assignment.model }),
        ...(assignment.effort === undefined
            ? {}
            : { effort: assignment.effort }),
        ...(limits.maxBudgetUsd === undefined
            ? {}
            : { maxBudgetUsd: limits.maxBudgetUsd }),
        ...(settings.skillsDirectory === undefined
            ? {}
            : { skillsDirectory: settings.skillsDirectory }),
    } as Request;
};