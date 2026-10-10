---
status: accepted
---

# Trust the agent-ready label: no pre-flight, no decomposition

An issue reaches `ready-for-agent` only after triage, grilling or `/to-tickets`
has specified it. The vendored triage skill defines the label as "fully
specified, ready for an AFK agent". Ralphie used to check each such issue again
with a read-only pre-flight session (could it start now, did it fit one
session) and to split issues it judged too big, or that ran out of review
rounds, into child issues. Pre-flight had no shell, so it guessed. It also
repeated a judgment a human had already made.

So Ralphie trusts the label. Every agent-ready issue goes straight to
implementation. The implementer reports hand-offs through its own channel, and
a run with no changes still needs the resolution verifier's proof. Ralphie
never splits an issue: a failure that used to lead to decomposition is now an
`implementation_exhausted` hand-off, and splitting work is a human's job.

Considered and rejected: giving pre-flight a read-only shell (still a guess
before any work starts), and moving the size check into AFK triage (off by
default, and skipped for issues a human labelled).

Consequences: the queue sees only native GitHub `blocked_by` links, so a
blocker written only in issue prose is ignored. An issue too big for one
session fails through the normal implementation budgets and comes back to a
human. Ralphie still reads the tracker's hierarchy: an issue with open native
sub-issues is a tracking issue and is never worked. If it blocks another issue,
its dependents wait for its open leaf descendants to close. This lets child
completion release dependents without requiring Ralphie to close the tracking
issue. Ralphie no longer closes finished parents.
