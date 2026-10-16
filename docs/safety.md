# Safety model

This page is for operators before they run Ralphie against a repository and for
contributors changing mutation paths. It is the authoritative reference for
Git/GitHub mutation boundaries, remote invariants, and workspace risks. Return
to the [documentation index](README.md) for the full
reading map.

> [!CAUTION]
> Ralphie commits verified work to `ralphie/issue-<n>`, based on the configured
> `branch`, and opens a draft PR against that base. Test against a disposable
> repository before enabling mutations.

## Delivery guardrails

Before each delivery push, Ralphie verifies that the checkout and `origin`
match the requested GitHub repository, the local delivery branch and HEAD are
expected, and HEAD is exactly one commit ahead of the previous verified head.
A base merge may also bring in base ancestors: its first parent must be the
previous verified head and the previous head must remain an ancestor.
The remote delivery branch must still match that previous head (or the expected
new commit); only the first push allows an absent remote branch. An existing
remote delivery branch is refused during preparation rather than overwritten.
Before scheduling, Ralphie re-reads the issue delivery PR: ready PRs await
merge, merged PRs close the issue, and closed unmerged PRs are handed to a human.
An orphaned draft is adopted only when its delivery branch holds nothing but
Ralphie's own commits (ADR-0009); otherwise it is handed to a human. Foreign
branch movement produces a human hand-off.
Hand-offs leave an open PR intact and link it instead of local patch diagnostics.

Candidates and review fixes are committed and pushed individually with
`Ralphie-Run: <run-id>` trailers. Each push uses explicit non-force mode and is
confirmed by reading the remote SHA. The configured base branch is never a
delivery push target. Approval retains all candidate commits and marks the PR
ready for review. With `merge: human`, it stays awaiting merge. With `auto`,
Ralphie waits for required checks and merges only after verification.
Required-check discovery reads rulesets, classic branch protection and the PR's
check rollup. If GitHub explicitly reports that the repository's plan cannot use
rulesets and a separate repository read confirms it is private, Ralphie treats
only the ruleset requirements as empty. Classic protection and check-rollup
requirements still apply; permission, authentication, rate-limit and other
errors stop delivery. GitHub documents which plans support private-repository
rulesets in [Managing rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets). An issue
closes and releases its dependents only after a fresh PR read reports merged
and a comparison proves its base contains the merge commit.
A proven no-change resolution opens no PR: `auto` posts the evidence and
closes the issue, while `human` hands it off as `already_resolved` for a person
to close.

GitHub mutations include opening draft PRs, posting one `COMMENT` review per
round, marking approved drafts ready, merging approved PRs, and enabling
native auto-merge after a policy refusal. Merge requests pin the reviewed head
SHA, prefer squash, and use a merge commit when squash is disabled. Base
updates are merged into the delivery branch without rebasing, verified, and
pushed without force. Required-check fixes and conflict fixes share the
existing review-round budget. Authentication failures, throttling and outages
are environmental faults, never policy fallbacks. Review verdicts live in the body,
not GitHub's approval/request-changes state, because the PR author cannot review
their own PR that way. Bodies and inline findings use the AI disclaimer; findings
are tagged blocking or non-blocking, and no PR labels are set.

Implementation sessions may use whatever shell their harness grants. Ralphie
does not filter their commands: sessions inherit the GitHub and git authority
available to Ralphie, while prompts state the allowed behavior. The remaining
automated checks are the read-only fingerprint guard, checkpoint restore, and
delivery's remote verification and non-force push (see
[Session authority](#session-authority)).

## Workspace risk

There is one intentionally destructive local behavior: when reusing an existing
repository checkout that is not clean, Ralphie runs the equivalent of `git reset
--hard` and `git clean -fd`, then aligns it with the selected remote branch.
Tracked modifications and untracked, non-ignored files inside that checkout are
discarded. Keep unrelated work outside Ralphie's workspace.

The workspace contains only repository checkouts; Ralphie's run state, events
and recovery artifacts live in run history under `$XDG_STATE_HOME/ralphie/runs`
([Operations and recovery](operations-and-recovery.md#state-and-artifacts)).
Harness credentials and settings belong to each harness CLI and are never
written to either; keep provider configuration outside the workspace.

The configured `workspace` is a root shared by runs. Ralphie removes only
`<workspace>/<run-id>/` recursively before preparing that run and again after
a successful run, after the same protected-path checks. Each run holds one
clone and one worktree per issue in flight; finishing an issue removes its
worktree. Other runs have separate directories. The retained
workspace after a failure is
[documented with cleanup and recovery](operations-and-recovery.md#cleanup). Use
a path dedicated to Ralphie:

```bash
bunx @beremaran/ralphie drain owner/repository \
  --set workspace=/tmp/ralphie
```

## Agent and mutation boundaries

Agent sessions run as headless harness CLI invocations rooted at the
repository checkout. Read-only roles run in the harness's read-only mode, which
always lets them read the whole checkout but not change it: Claude Code plan
mode limited to the Read, Glob and Grep tools, Codex's shell inside its
read-only sandbox, pi limited to its read, grep, find and ls tools, and
OpenCode's `plan` agent. Their prompts say only that the session is read-only
and name no tools, since what a session reads with differs by harness. Not
every read-only mode can run Git, so Ralphie puts the diff and the repository
facts in the prompt. The `implementer` and `fixer` run under their
[approval mode](#approval-modes) and may edit the checkout. Post-task
verification fails the task when the checkout's branch or head moved anyway.
Structured decisions are returned as a result validated against the canonical
Zod schema (natively where the harness supports it, otherwise from a final
JSON block, with a bounded number of corrections), and the validated value is
what the domain boundary accepts. A repository-backed blocker is the
implementer's `needs_attention` status with a `needsAttention` object (`reason`
and `questions`) in that result. It is not a mutation-capable tool, and Ralphie verifies the request before handing
off. Ralphie
stages, verifies, commits, pushes, and mutates
GitHub through deterministic domain services. Ralphie's GitHub write surface is
hand-off comments and labels, AFK triage comments and labels, issue closure,
and draft PR creation, COMMENT reviews and ready-for-review transitions;
Git delivery pushes each verified candidate to its delivery branch. Ralphie never creates issues, attaches
sub-issues, adds dependency links, or closes tracking parents. Invalid output or a harness failure
becomes a failed issue outcome without proceeding to the next operation.
A turn that produces no assistant message fails instead of producing a
decision.

Protected maintainer choices are also enforced before verification: a staged
change that selects a project license fails closed unless that exact license
is authorized by the issue text, deferring to a maintainer decision instead of
silently establishing policy.

Verification runs the checkout's executable pre-commit hook, if any, then the
commands listed under `verify` in `repos/<owner>/<repo>.yaml`; with neither, the gate is
skipped and review proceeds on the staged diff. A passing hook may restage
the files it formats, and the gate verifies the tree it leaves. Ralphie's own
commits use `--no-verify`, so the pre-commit hook runs once, in the gate,
where its failure can be repaired; `commit-msg` hooks do not run. Configured
commands run against the staged tree
and their evidence is
bound to that tree before review or commit. A non-zero hook or command exit is treated
as actionable implementation feedback: the fix session (the implementer's, resumed) receives bounded
failure evidence, and Ralphie restages and retries up to `limits.verificationFixes` times.
A `verify` command changing the staged tree and exhausted repair remain
hard safety stops. The delivery push path never uses force. See
[Workflows](workflows.md) for the complete implementation and delivery sequence,
and [Operations and recovery](operations-and-recovery.md) for what remains
available after a safety stop.

## Approval modes

Read-only roles never edit and ignore the approval mode. The editing roles
(`implementer` and `fixer`) run under `approval`, set at the top level of the
configuration and overridable per repository and per harness
(`harnesses.<name>.approval`):

- `safe` (default) uses the harness's own approval or sandbox: Claude Code
  auto mode, or the Codex workspace-write sandbox.
- `yolo` turns off every approval and sandbox check (Claude Code
  `bypassPermissions`, Codex `--dangerously-bypass-approvals-and-sandbox`, and
  the only mode pi and OpenCode have). Use it only in an environment that is
  already isolated.

Before any work starts, Ralphie checks that every assigned harness starts,
that `safe` is actually granted where configured (Claude Code can silently
fall back from auto mode), and that no editing role runs on pi or OpenCode
without `yolo`, because neither has a sandbox or approval system. A failure
stops the run within seconds and names the configuration change that fixes it,
such as `harnesses.pi.approval: yolo` or moving the role with
`roles.implementer`. Spend caps (`limits.maxBudgetUsd`) are covered in
[Configuration](configuration.md#limits).

Each session also has a wall-clock limit
([`limits.sessionTimeoutMinutes`](configuration.md#limits)); exceeding it kills
the session's whole process group, so tools the harness started die with it.

## Session authority

Every session inherits the GitHub and git authority available to Ralphie,
including its token or `gh auth login` profile and its git credentials. Sessions
may use `gh` to read issues, pull requests, comments and CI results. Their
prompts instruct them not to create, edit, comment on, label, close or reopen
GitHub issues, and not to commit or push. These are behavioral instructions,
not technical restrictions: a session that ignores them can mutate GitHub or
commit and push when the inherited credentials allow it. The `origin` push URL
is not disabled inside the workspace.

Ralphie retains three checks around session work:

- **Read-only fingerprint guard.** Before and after every read-only session,
  Ralphie fingerprints HEAD, the index, tracked changes and untracked file
  contents. Any difference fails the session (kind `access`) and the issue.
- **Checkpoint restore.** On a failed issue outcome, Ralphie restores and
  verifies the local checkout against its saved clean issue checkpoint. This
  does not undo a GitHub mutation or a push a session already made.
- **Verified delivery.** Ralphie's delivery push is non-force, rechecks the
  expected remote branch immediately before pushing, and verifies the remote
  afterwards. Unexpected remote movement, including an early session push,
  stops delivery instead of being adopted or overwritten. This detects the
  movement; it does not reverse the session's push.

For a hard boundary on the credentials and repositories available to sessions,
run Ralphie under a dedicated OS user with only the intended credentials, or
use a fine-grained GitHub token scoped to the target repository with only the
permissions Ralphie needs. Sessions inherit those permissions. A repository
scope limits which repository the token can reach; it does not make access
read-only within that repository.

## Bounded command execution

No command runs unbounded. Every process Ralphie spawns carries a hard
deadline so a hung process fails loudly instead of stalling an issue run:

- **Sessions** are bounded by `limits.sessionTimeoutMinutes`, described above.
- **Ralphie-owned commands** (git and `gh` operations against the repository,
  workspace preparation, authentication checks) default to a 10-minute timeout.
- **Verification commands** (the pre-commit hook and `verify`) each run
  under a 30-minute timeout because they execute the repository's full gate;
  they are the deliberate exception to the shorter defaults. With no hook and
  no command configured, no verification process runs.

A timed-out command is killed (including its process tree) and reported as
`CommandTimeoutError` with the deadline and command in the message. These
deadlines are fail-closed bounds, not retry budgets: they turn an indefinitely
stuck session into a recoverable, reported failure.

## Local browser server

`ralphie run` binds to loopback by default. Its per-launch random token protects
all routes, including static assets. The printed launch URL exchanges the token
for an `HttpOnly; SameSite=Strict; Path=/` session cookie named `ralphie_<port>`
and redirects to remove the query token. Cookies expire with the browser session
and become invalid on server restart. An unauthenticated or stale tab receives a
401 page directing it to the terminal's printed URL. The token is held in memory;
it is absent from the run-history lock and event logs. `--open` passes the launch
URL to the system browser opener. Treat terminal output and browser access as
credentials.

A non-loopback bind exposes the server to other machines and prints a warning.
Anyone who obtains the launch URL can use every server control. HTTP provides no
transport encryption, so use trusted networks. The guard protects against hostile
websites and DNS rebinding, rather than other processes running as the same user:
Host must be `localhost` or an IP literal at the bound port. A present Origin must
match `http://<Host>` exactly. Mutations require that Origin and an
`application/json` content type. `Sec-Fetch-Site`, when present, must be
`same-origin`, or `none` on top-level GET navigation. No CORS headers are emitted.
Every route passes through the guard before authentication. Bodies are limited
to 1 MiB by the HTTP adapter.

The same authenticated boundary covers every server mutation: starting a run,
its pause, resume, stop and end controls, deleting finished run history,
tracking or untracking a repository, and saving a configuration document.
Every other route — repository and run lists, the queue preview, the resolved
limits, config reads and validation, run events, and the live stream — only
reads. Untracking preserves run history and GitHub state, but is refused with
`409` while the repository has an active or interrupted run.

### Run controls over the server

- **Start** (`POST /api/repositories/:owner/:repo/runs`) registers a run only after
  its configuration and harness checks pass; a failing check refuses the start
  with `422`. At most one run per repository is active or interrupted, so a
  second start is `409`. Runs of different repositories share the process slot
  pool.
- **Pause, resume, stop and end** act on a live run as described in
  [operations](operations-and-recovery.md#run-controls-and-outcomes). `resume` also
  resumes an interrupted run from its saved state, and `end` also ends one for
  good without starting a session.
- **Delete** (`DELETE /api/runs/:id`) removes finished run history only. An active
  or interrupted run is refused with `409`.
- **Shutdown** interrupts every live run, saving it as `interrupted`, and waits for
  each to settle before the server exits. It never ends a run.
- Startup settles leftover runs with the same rules as `drain`, with a notice for
  each, and starts none. A run stays idle until someone resumes or ends it.
 Static files are confined to the built UI directory, including
symlink resolution. API responses and the HTML shell use `no-store`; hashed
assets are immutable. Content Security Policy limits sources to the server,
allows blob workers, data-URI fonts (Monaco's icons) and inline styles for
its layout, and prevents framing. Referrers are disabled. The lock records only the server's token-free
URL and is acquired after binding, then removed on clean shutdown.


## Repository tracking and configuration saves

The authenticated local API may create a tracked repository file, delete that
file, or save an existing configuration document. These mutations use the
same Host, Origin, Fetch Metadata and JSON request guard as every server
mutation. Logical config names are validated before the adapter maps them to
disk; request strings are never used as arbitrary filesystem paths.

Tracking resolves the repository's canonical casing from GitHub, then creates
`repos/<owner>/<repo>.yaml` exclusively with only the schema modeline.
Untracking removes the selected file and leaves run history, workspaces and
GitHub untouched. The run API adds the active-run conflict check separately.
Queue preview reads configured intake and native blockers through the same
helpers as a run, and performs no sessions or Git/GitHub mutations.

A save requires the loaded content hash and full per-file and merged
validation. Invalid content and stale hashes leave the document unchanged.
Raw comments are retained; parser diagnostics omit source excerpts. Config
and backup contents stay outside run history. See
[Operations and recovery](operations-and-recovery.md#config-documents-and-conflicts)
for the atomic replacement and rolling backup contract.

## Problem-report sharing and repair authority

Collecting a report preview has no external side effects. Submitting it shares the
displayed description and diagnostics in Ralphie's public GitHub issue tracker.
Full prompts/transcripts require separate opt-in before previewing. Redaction is
best effort; the preview is the operator's opportunity to remove sensitive material
by changing the scope or excluding transcripts before sharing.

Fix in background also sends the approved bundle and Ralphie source to the chosen
harness provider. Repair sessions inherit the same GitHub/git authority as other
sessions; prompts cannot technically prevent them from pushing or mutating GitHub.
OpenCode's full-permission access is stated before starting. Deterministic delivery
checks the repair branch and upstream remote, rejects session-created commits,
ensures verification leaves reviewed source unchanged, and pushes only
the dedicated repair branch without force. A fork is created when upstream write
access is absent. The intended result is an upstream PR, never an automatic merge
or release. A server restart preserves evidence and interrupts the job rather than
automatically repeating external mutations or model usage.
