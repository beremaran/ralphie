# Safety model

This page is for operators before they run Ralphie against a repository and for
contributors changing mutation paths. It is the authoritative reference for
Git/GitHub mutation boundaries, remote invariants, and workspace risks. Return
to the [documentation index](README.md) for the full
reading map.

> [!CAUTION]
> Ralphie commits approved work and pushes directly to the branch selected by
> `branch` in `repos/<owner>/<repo>.yaml` (default `main`, otherwise `master`). Test against a disposable repository before enabling mutations.

## Delivery guardrails

Delivery automation deserves explicit guardrails. Before agent work and again
before a push, Ralphie verifies that:

- the checkout and `origin` match the requested GitHub repository;
- the local checkout is still on the selected branch and expected commit;
- the remote branch has not moved from the captured base;
- the result is exactly the expected local commit; and
- the push is non-force.

If any invariant fails, Ralphie halts instead of guessing or retrying a
dangerous operation.

Delivery is one deterministic operation: it creates exactly one commit from the
allowed staged tree, re-checks the local branch/head and the remote base
immediately before the push, and pushes only with Git's non-force mode. A push
response is not proof; an authoritative remote branch read establishes whether
the commit arrived, including reconciliation of a lost push response. Movement
detected before staging/commit prevents the commit from being created; movement
detected before or during delivery is never followed, reset over, or
force-pushed over. Cancellation is checked at every mutation boundary, the push
is attempted at most once, and failures and cancellations leave a clean,
recoverable checkout.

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

Ralphie removes the entire workspace recursively before preparing a run and
again after a successful run, after protected-path checks. The retained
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
hand-off comments and labels, AFK triage comments and labels, and issue closure;
Git delivery pushes the reviewed commit. Ralphie never creates issues, attaches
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
hard safety stops. The direct-push path never uses force. See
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
