import type {
    HarnessRole,
    HarnessService,
    SessionRequest,
} from "../../harness/ports.ts";
import type { HarnessOutcome } from "../../harness/ports.ts";

/** A harness session of one issue, by role and the harness's own id. */
export type IssueSessionId = {
    readonly role: HarnessRole;
    readonly harnessSessionID: string;
};

/**
 * The harness session ids of every issue in flight. `recorded` holds the
 * latest id per role, which run state saves. `resumable` holds the ids a
 * resumed issue may continue; each is taken once, by the first session of
 * that role, so later sessions of the step start fresh.
 */
export type SessionRegistry = {
    readonly record: (issueNumber: number, session: IssueSessionId) => void;
    readonly recordedFor: (
        issueNumber: number,
    ) => ReadonlyArray<IssueSessionId>;
    /** Seeds a resumed issue's sessions from its saved state. */
    readonly seed: (
        issueNumber: number,
        sessions: ReadonlyArray<IssueSessionId>,
    ) => void;
    /** The id to continue for this role, consumed; undefined when none is left. */
    readonly take: (
        issueNumber: number,
        role: HarnessRole,
    ) => string | undefined;
};

export const makeSessionRegistry = (): SessionRegistry => {
    const recorded = new Map<number, Map<HarnessRole, string>>();
    const resumable = new Map<number, Map<HarnessRole, string>>();
    const roleMap = (
        table: Map<number, Map<HarnessRole, string>>,
        issueNumber: number,
    ): Map<HarnessRole, string> => {
        const existing = table.get(issueNumber);
        if (existing !== undefined) return existing;
        const created = new Map<HarnessRole, string>();
        table.set(issueNumber, created);
        return created;
    };
    return {
        record: (issueNumber, session) => {
            roleMap(recorded, issueNumber).set(
                session.role,
                session.harnessSessionID,
            );
        },
        recordedFor: (issueNumber) =>
            [...(recorded.get(issueNumber) ?? new Map())].map(
                ([role, harnessSessionID]) => ({ role, harnessSessionID }),
            ),
        seed: (issueNumber, sessions) => {
            for (const session of sessions) {
                roleMap(recorded, issueNumber).set(
                    session.role,
                    session.harnessSessionID,
                );
                roleMap(resumable, issueNumber).set(
                    session.role,
                    session.harnessSessionID,
                );
            }
        },
        take: (issueNumber, role) => {
            const pending = resumable.get(issueNumber);
            const id = pending?.get(role);
            pending?.delete(role);
            return id;
        },
    };
};

/**
 * Wraps the harness so every session's id is recorded as its outcome arrives,
 * and so a resumed issue's first session of a role continues its saved
 * session. When that resume fails (other than by cancellation), the step
 * restarts as a fresh session. Neither path counts as an attempt, which is
 * spent by the executor, not here. Read-only sessions always start fresh.
 */
export const resumingHarness = (input: {
    readonly harness: HarnessService;
    readonly registry: SessionRegistry;
    /** Called after each session's id is recorded, so the id is saved at once. */
    readonly onRecorded: () => Promise<void>;
}): HarnessService => {
    const { harness, registry, onRecorded } = input;
    type AnyRequest = SessionRequest;
    type AnyOutcome = HarnessOutcome<unknown>;
    const record = async (request: AnyRequest, outcome: AnyOutcome) => {
        const harnessSessionID = outcome.ok
            ? outcome.harnessSessionID
            : outcome.failure.harnessSessionID;
        if (harnessSessionID !== undefined) {
            registry.record(request.issue, {
                role: request.role,
                harnessSessionID,
            });
            await onRecorded();
        }
        return outcome;
    };
    const run = async (request: AnyRequest): Promise<AnyOutcome> => {
        const runFresh = (): Promise<AnyOutcome> =>
            (harness.run as (r: AnyRequest) => Promise<AnyOutcome>)(request);
        if (request.resumeSessionID !== undefined) {
            return record(request, await runFresh());
        }
        const saved =
            request.access === "read-only"
                ? undefined
                : registry.take(request.issue, request.role);
        if (saved === undefined) return record(request, await runFresh());
        const resumed = await (
            harness.run as (r: AnyRequest) => Promise<AnyOutcome>
        )({
            ...request,
            resumeSessionID: saved,
        });
        if (resumed.ok || request.signal?.aborted === true) {
            return record(request, resumed);
        }
        return record(request, await runFresh());
    };
    return { run: run as HarnessService["run"] };
};