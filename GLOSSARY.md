# Ralphie

Ralphie turns open GitHub issues into reviewed commits on a branch. Its delivery
language distinguishes a locally created commit from a commit confirmed at the
remote branch.

## Language

### Harnesses and sessions

**Harness**:
An external coding-agent program (such as Claude Code, Codex, OpenCode, or pi)
that Ralphie drives headlessly to do reasoning and edits.
_Avoid_: Agent, provider, backend

**Session**:
One harness conversation serving one role for one issue. It starts from a
fresh context and may span several headless invocations, such as correction
turns or resuming after a stall.
_Avoid_: Agent, run, conversation

**Role**:
The purpose a session serves in the workflow, such as implementer or reviewer.
Each role is assigned a harness.
_Avoid_: Agent, profile, stage

**Read-only session**:
A session whose role only inspects the checkout, such as a review or a
verification, and makes no changes to it. It can always read the whole
checkout; what it cannot do is change it.
_Avoid_: No-shell session, sandboxed session

**Skill overlay**:
Ralphie's own instructions layered on top of an unmodified vendored skill,
where Ralphie's contract departs from the skill's literal text.
_Avoid_: Patch, fork

### Runs

**Server**:
The long-lived local Ralphie process that holds every repository's runs. One
server owns a run history at a time.
_Avoid_: Daemon, backend

**Repository**:
A GitHub repository Ralphie tracks, identified by `owner/repo`, with its own
settings, including the branch it delivers to. A repository is tracked at
most once.
_Avoid_: Repo entry, project, target

**Run**:
One pass over one repository's issue queue, ending when nothing eligible is
left or the user stops it. A repository has at most one active run, which
works up to its concurrency limit of issues at once.
_Avoid_: Job, session, batch

**Eligible issue**:
A queued issue whose blockers are all closed, so a run may start it now.
_Avoid_: Ready issue, unblocked issue

**Environmental fault**:
A failure caused by Ralphie's surroundings rather than the issue, such as an
exhausted quota, an expired login, an unavailable model or an unreadable
checkout. It never hands an issue off.
_Avoid_: Halting failure, transient error

**Stalled run**:
An active run that has stopped starting issues because of an environmental
fault and waits, with the affected session frozen, until the fault clears.
_Avoid_: Halted, blocked, paused

**Workspace**:
The disposable directory holding the checkouts one run works in, one for each
issue in flight. Ralphie deletes it before the run and after a successful one.
_Avoid_: Run directory, state directory

**Run history**:
The record Ralphie keeps of its recent runs outside the workspace: each run's
state, its event log with every session's transcript, and its hand-off
diagnostics. Deleting the workspace never touches it.
_Avoid_: Run artifacts, logs

### Issues

**Agent-ready issue**:
An open issue carrying the configured intake label, which by default is the
`ready-for-agent` triage label. The label means the issue is fully specified
and ready for an AFK agent, so Ralphie never checks its readiness or size again.
_Avoid_: Actionable issue, eligible issue

**Blocker**:
An issue named by a native GitHub `blocked by` relationship as a prerequisite
for another issue, regardless of its repository, labels or inclusion in a run;
it stops blocking when closed, regardless of its closure reason. A tracking
issue instead blocks on its open leaf descendants.
_Avoid_: Body dependency, prerequisite link

**Tracking issue**:
An issue with open native sub-issues. Its children carry the work, so it is
never worked itself; when it is a blocker, its dependents wait for its open
leaf descendants to close. Ralphie leaves tracking issues open.
_Avoid_: Parent, epic, decomposed issue

**Hand-off**:
Returning an issue to humans by moving it to a human-facing triage label with
an explanatory comment.
_Avoid_: Needs attention, notification, escalation

### Delivery

**Candidate commit**:
A local commit Ralphie creates from staged session changes so they can be
reviewed; it is squashed into the created commit and never pushed.
_Avoid_: WIP commit, review commit

**Created commit**:
A local commit that may not yet be present at the intended remote branch.

**Commit delivery**:
The delivery of an already-created commit to its intended remote branch,
including the evidence establishing whether it arrived.

**Confirmed push**:
A commit delivery for which an authoritative remote branch read matches the
created commit.

**External movement during push reconciliation**:
An authoritative remote branch result that matches neither the expected prior
commit nor the created commit.
_Avoid_: Ambiguous push (when this remote evidence is available)
