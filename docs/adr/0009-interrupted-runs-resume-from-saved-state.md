---
status: accepted
---

# Interrupted runs resume from saved state

Until 1.0 Ralphie never loaded a previous run's state: `state.json` was written
for observability, and an interrupted run was simply rerun. A long-lived server
that holds several repositories' runs, each with issues in flight, draft pull
requests and frozen sessions, would lose all of that on every restart. So
stopping the server (Ctrl-C, SIGTERM or a crash) now leaves its active runs
**interrupted**, and an interrupted run can be resumed.

Resuming is never automatic. After a restart an interrupted run is shown but
idle until the user resumes it or ends it, and the headless entry point resumes
only when explicitly asked to; otherwise an interrupted run blocks it. Someone
restarting a server has often seen something wrong, and resuming on startup
would spend quota and write to GitHub before they could look. An interrupted
run is still its repository's active run: it blocks a new one, is never
pruned, and keeps its issues. Ending it is the same End as on any active run:
its issues end `interrupted`, the workspace is kept, and nothing on GitHub
changes.

Saved state is trusted only for what Ralphie alone knows: the run, its queue,
each issue's step, attempt and review-round budgets, its checkpoint and the
harness session ids. Anything external (issue labels and state, pull request,
review and check state, the delivery branch head) is re-read on resume and
reconciled through the existing ADR-0008 paths, never trusted from disk. State
is written atomically at every step transition, as soon as a session id is
known, around every external mutation and on queue changes.

- A session that was in flight resumes like a session frozen by a stall
  (ADR-0007): the same session if the harness can resume it, otherwise the
  step restarts from the checkpoint. Read-only sessions always restart fresh.
  Neither uses an attempt.
- Every GitHub mutation is recorded as an intent before it happens and as an
  outcome after, generalising the pending hand-off. On resume each pending
  intent is checked against GitHub (body markers, labels, pull request state)
  and finished or dropped.
- A worktree that is missing or no longer matches its recorded head is rebuilt
  from the remote delivery branch, or the base if nothing was pushed, and its
  step restarts. At most one step's unpushed work is lost.
- A run that cannot resume is ended at startup with a notice: one saved by
  another `RUN_STATE_VERSION` (state is never migrated), one whose repository
  is no longer tracked, and one whose repository's branch changed.

## Consequences

- An open draft pull request that no live run owns is **adopted** by the next
  run that reaches its issue, if every commit on the delivery branch since the
  merge base is a base merge or carries Ralphie's `Ralphie-Run: <run-id>`
  trailer. The branch head becomes the issue's checkpoint and candidate, which
  goes through verification and review with fresh budgets. Any other commit
  hands the issue off with the draft linked. Only a ready pull request now makes
  an issue awaiting merge; this amends ADR-0008.
- Candidate and base-merge commits carry the `Ralphie-Run` trailer.
- The recovery contract in `docs/operations-and-recovery.md` changes.
