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
The purpose a session serves in the workflow, such as implementer or
spec-reviewer. There are seven, and each is assigned a harness.
_Avoid_: Agent, profile, stage

**Shared assignment**:
A harness assignment that several roles inherit unless they set their own:
`default` for every role, `reviewer` for both reviewer roles. It is not a role.
_Avoid_: Alias, role group, reviewer role

**Unverified harness**:
A harness whose adapter has not been checked against a live model. Roles may
use it only after the user opts in.
_Avoid_: Beta harness, unsupported harness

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
Ralphie process, a server or a headless drain, owns a run history at a time.
_Avoid_: Daemon, backend

**Headless drain**:
A Ralphie process that runs one tracked repository's queue to its end without a
browser, for scripts and CI, then exits.
_Avoid_: Headless mode, CLI run, batch run

**Repository**:
A GitHub repository Ralphie tracks, identified by `owner/repo`, with its own
settings, including the branch it delivers to. A repository is tracked at
most once. Untracking a repository keeps its run history.
_Avoid_: Repo entry, project, target

**Run**:
One pass over one repository's issue queue, ending when nothing eligible is
left or the user stops or ends it. A repository has at most one active run,
which works up to its concurrency limit of issues at once.
_Avoid_: Job, session, batch

**Eligible issue**:
A queued issue whose blockers are all closed, so a run may start it now.
_Avoid_: Ready issue, unblocked issue

**Issue settings**:
The effective settings an issue was started with, fixed for the rest of its
work in the run. A settings change reaches only issues started after it,
unless a stall freezes the issue first.
_Avoid_: Config snapshot, issue config

**Environmental fault**:
A failure caused by Ralphie's surroundings rather than the issue, such as an
exhausted quota, an expired login, an unavailable model, an unreadable
checkout or an invalid configuration. It never hands an issue off.
_Avoid_: Halting failure, transient error

**Stalled run**:
An active run that has stopped starting issues because of an environmental
fault and waits, with the affected session frozen, until the fault clears.
_Avoid_: Halted, blocked, paused

**Paused run**:
An active run the user has paused. It starts no issues, and its issues in
flight hold at their next step boundary until the user resumes it.
_Avoid_: Stalled, suspended, held

**Stop**:
The user's request to finish a run gracefully: it starts no more issues, lets
the issues in flight finish, and then the run ends. It cannot be withdrawn.
_Avoid_: Drain, quit

**End**:
The user's request to finish a run immediately: its sessions are cut and its
issues in flight end `interrupted`, leaving the workspace and GitHub as they
are.
_Avoid_: Kill, cancel, abort

**Interrupted run**:
An active run whose server stopped while it was working. It keeps its issues
and their progress and does nothing until the user resumes or ends it.
_Avoid_: Crashed run, suspended run, paused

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

**Pull request delivery**:
Delivering an issue's changes through a pull request from its delivery branch
into the repository's configured branch; the only way Ralphie delivers code.
_Avoid_: Direct push

**Delivery branch**:
The one branch Ralphie creates for an issue, named from the issue number alone.
_Avoid_: Feature branch, PR branch

**Candidate commit**:
A commit Ralphie creates from staged session changes so they can be reviewed;
it is pushed to the delivery branch as part of the pull request's history.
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

**Merge policy**:
A repository's choice of whether Ralphie merges its own approved pull requests
or leaves every merge, and every closure, to a person.

**Confirmed merge**:
A merge for which GitHub reports the pull request merged and the configured
branch contains its commit.

**Awaiting merge**:
An issue whose pull request is ready for review; it is neither scheduled nor
closed for its dependents.
_Avoid_: Delivered, pending
