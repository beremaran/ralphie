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
One headless invocation of a harness, starting from a fresh context.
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

**Workspace**:
The disposable directory holding the repository checkouts a run works in.
Ralphie deletes it before a run and after a successful one.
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
