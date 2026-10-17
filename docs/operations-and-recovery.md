# Operations and recovery

This page is for operators inspecting a run, integrating Ralphie's output,
or understanding what remains after interruption or failure. It is the
authoritative reference for progress output, artifacts, state, cancellation,
and cleanup. Start at the [documentation index](README.md) for other audience
paths.

## Config documents and conflicts

The local server exposes `GET /api/repositories` with validation diagnostics
per tracked repository. `POST /api/repositories` accepts
`{"repository":"owner/repo"}`, resolves GitHub's canonical casing and creates
its repository file. `DELETE /api/repositories/<owner>/<repo>` untracks that
file and keeps run history. A case-colliding file can be removed by its exact
spelling. `GET /api/repositories/<owner>/<repo>/queue` previews intake order
and native blockers without starting sessions or mutating GitHub.
`GET /api/repositories/<owner>/<repo>/limits` returns the resolved
`{concurrency, maxIssuesInFlight}` a run of that repository schedules with now;
the Run tab shows the smaller as the effective concurrency cap.

`GET /api/config/<file>` returns `{text}` and a quoted SHA-256 `ETag`.
`<file>` is the logical name `config` or `repos/<owner>/<repo>`, with no file
extension or disk path. `POST /api/config/<file>/validate` accepts `{text}`
and returns `{valid, diagnostics, changes}` without writing. Each diagnostic
identifies its file and message; each change gives a setting `path` and
`scope`. The same checks run again on save.

`PUT /api/config/<file>` accepts `{text}` and requires `If-Match` with the
loaded ETag. Missing `If-Match` returns `428`; changed content returns `412`.
Reload the document, review the changes and save against its new ETag. Invalid
content returns `422` with diagnostics and leaves the file unchanged. A
successful save returns its text, change scopes and new ETag.

The config adapter serializes saves, writes an exclusive temporary file next
to the target, flushes it with `fsync`, rechecks the old hash, preserves one
rolling `<file>.bak`, and atomically renames the new document into place.
Permissions are preserved. A symlinked config keeps its symlink and updates
the resolved target; its backup is next to that target. Backups are never
YAML files under `repos/` and never enter run history. External edits detected
before replacement cause a conflict; writers outside Ralphie do not
participate in its serialization. Temporary files are removed on failure.

## Progress output

While each session runs, Ralphie translates its harness's native event stream
into one harness-neutral set of session events: assistant text and thinking,
tool calls, tool results, errors, and token usage. A run records only these
events, so the event log looks the same whichever harness ran the session.
Issues run in parallel up to the configured limits, so records from different
issues interleave; each `session_event` names its role and issue. JSON output
carries every session event for integrations; see
[Session events](#session-events).

A run writes two things. The progress and session records go to the run's
`events.jsonl` in run history. Without `--output json`, only lifecycle lines
reach stderr: first the run id and the run-history path, then, when the queue
has drained, a one-line summary of the outcome counts. Failures are reported by
the error message and the exit code. With `--output json`, stdout carries
exactly the records `events.jsonl` persists, one JSON object per line, and
stderr stays empty: every line parses as one complete JSON record and values
are preserved as supplied. A drain has no interactive display; the browser app
is the interface in `ralphie run`.

JSON events use a stable operational vocabulary and include `runId`,
`timestamp`, `stage`, `status`, and `message`. Hand-off events identify
whether agent work was skipped. Human-readable hand-off decisions name
the issue number and title and show the current/total queue position. JSON
output retains the complete event payload, including the structured details
field; human-readable output never renders that field. A
`hand-off` event includes its reason, summary, evidence, questions,
diagnostic or artifact path, and queue position. The record that reports the
posted hand-off comment carries its `commentId`, so the browser links that
exact comment (`#issuecomment-<id>`); a run recorded before this links its
issue thread instead.
Depending on the event, it may also include the repository, review attempt,
session ID, commit SHA, created issue numbers, or diagnostic paths. Supplied
progress-event values are preserved as-is; session transcripts are never
redacted.

### Run-history lock

`<state>/ralphie/lock` (`$XDG_STATE_HOME`, default `~/.local/state`) is
created exclusively and holds `{ "pid", "kind", "url"?, "startedAt" }`. `drain`
writes `kind: "drain"`; the server writes `kind: "server"` with its URL. A
lock whose pid is no longer running is taken over with a notice on stderr. A
live lock fails the command, naming the server's URL when `kind` is `server`
and the pid otherwise. A clean exit removes the lock. A lock file that cannot
be parsed is treated like a dead holder's.

### Session events

Each `session_event` record wraps one session event with the session it
belongs to:

```json
{"type":"session_event","sessionID":"claude-7d3e2a1b","directory":"/work/owner/repo","harness":"claude","role":"implementer","issue":42,"title":"Implement #42","event":{"type":"tool_call","callId":"call-1","name":"Bash","input":{"command":"bun test"}}}
```

| Field       | Meaning                                                   |
| ----------- | --------------------------------------------------------- |
| `sessionID` | Ralphie's id for the session.                             |
| `role`      | Role of the session, such as `standards-reviewer`.        |
| `issue`     | Number of the issue the session works on.                 |
| `directory` | Working directory of the session.                         |
| `harness`   | Name of the harness that ran the session, such as `claude`. |
| `title`     | Human-readable session label; omitted when there is none. |
| `event`     | One of the event shapes below, discriminated by `type`.   |

`event` is one of:

- `{"type":"session_started"}`: the session began producing work.
- `{"type":"assistant_text","kind":"text"|"thinking","text":…,"done":…}`: a
  fragment of assistant output. Fragments of one `kind` concatenate into a
  block until one arrives with `done: true`. `text` is only the fragment: a
  closing fragment may be empty, and a whole block may arrive as a single
  fragment with `done: true`.
- `{"type":"tool_call","callId":…,"name":…,"input":{…}}`: the assistant
  started a tool. `callId` pairs the call with its result.
- `{"type":"tool_result","callId":…,"name":…,"output":…,"isError":…}`: the
  tool finished. `output` is its text output, empty when it has none.
- `{"type":"error","message":…}`: the harness or model reported a failure.
- `{"type":"usage","inputTokens":…,"outputTokens":…}`, optionally with
  `cacheReadTokens`, `cacheWriteTokens`, and `costUsd`: tokens, and cost where
  the harness reports it, consumed since the session's previous `usage` event.
  Sum the events for a session total.
- `{"type":"session_finished"}`: the session stopped producing work. Failures
  are reported by `error` events, not here.

Tool names and `input` fields are the harness's own (for example Claude Code's
`Bash` tool takes `command`), so consumers that need tool-specific detail should key
on `harness` as well as `name`.

## State and artifacts

Each run uses `<workspace>/<run-id>/`, containing `clone/` and one
`issues/<issue-number>/` worktree per issue in flight (`concurrency` issues may
execute at once). The injected run layout builds all these paths. A finished
issue loses its worktree; a frozen or interrupted issue keeps it for recovery.
Run history (state, events and recovery artifacts) lives outside it, so
removing the workspace never deletes an earlier run's log or diagnostics:

```text
$XDG_STATE_HOME/ralphie/runs/<owner>/<repo>/<run-id>/
├── state.json
├── events.jsonl
└── issues/
```

`$XDG_STATE_HOME` defaults to `~/.local/state` when it is unset or not an
absolute path. Harness credentials and settings belong to each harness CLI and
are never written under this path. Owner and repository are lowercased.

Retention is per repository. When a run finishes and the repository's
effective `history.autoCleanup` is on, Ralphie deletes that repository's
oldest finished runs beyond `history.keep` (read at that moment). Active and
interrupted runs are neither counted nor deleted, and other repositories are
untouched. Untracking a repository leaves its run history alone. Flat
`runs/<run-id>/` directories from before 1.0 are ignored (never read,
migrated or pruned); delete them by hand if you no longer need them.

`events.jsonl` is the run's complete record in the order it happened, in
every output mode: every progress event and, as `session_event` records (see
[Session events](#session-events)), the transcript of every session. It is
written until the process exits, so it also holds the cleanup and final run
events.

A normal issue execution obtains a durable per-issue artifact store at:

```text
$XDG_STATE_HOME/ralphie/runs/<owner>/<repo>/<run-id>/issues/<issue-number>/artifacts.json
```

The store prevents accidental overwrites and records checkpoints, review attempts, commit messages, created
commits, resolution proof, hand-off decisions, and pending hand-off requests.
Loading old stores drops `preflight-decision`, `issue-breakdown-decision`,
`created-issue-numbers`, and `created-issue-dependencies` entries while keeping
other valid artifacts. Saved run state drops `maxDecompositionDepth` and the
`decomposer` assignment, and migrates `preflight` to `hand-off-verifier`. A saved
`preflight` active stage remains readable and resumes into implementation. Stale or legacy un-fingerprinted decisions are removed on load
without disturbing the other artifacts for the issue.

A successful or interrupted run uses this more detailed layout (harness
configuration is not stored in this tree):

```text
$XDG_STATE_HOME/ralphie/runs/<owner>/<repo>/<run-id>/
├── state.json
├── events.jsonl
└── issues/
    └── <issue-number>/
        ├── artifacts.json
        ├── review-exhaustion/
        │   ├── changes.patch
        │   └── metadata.json
        └── hand-off-<id>/
            ├── changes.patch
            └── metadata.json
```

When review rounds run out, `review-exhaustion/` preserves the patch and ordered
review decisions before checkpoint restoration. Ralphie verifies the restored
branch and HEAD before returning an `implementation_exhausted` hand-off with the
diagnostic directory. Failed preservation, restoration or verification leaves
the issue failed; it never publishes a successful hand-off.

`state.json` is versioned, schema-validated, and atomically replaced. It
contains the run id, repository and branch, the role assignments (harness,
model, effort), the run-scoped settings (intake, hand-off labels and triage),
pending and completed queue numbers, processed count, outcomes, the issue
settings each start ran with, the checkout invariant, and the update time.
Each issue in flight also has its step (`stage`), its issue base (`checkpoint`),
its worktree's HEAD at the last save (`worktreeHead`) and its latest harness
session ids per role. State is saved before the queue starts, at each step
transition, as soon as a session id is known, after each issue outcome, after
queue refreshes, and at final completion. Ralphie loads a previous run's state
only to resume an interrupted run (see [Interruption and recovery](#interruption-and-recovery)).

## Failure, cancellation, and exit status

```mermaid
stateDiagram-v2
    [*] --> Active: start
    Active --> Active: persist issue/queue progress
    Active --> Complete: queue empty
    Active --> Interrupted: error, Ctrl-C or SIGTERM
    Interrupted --> Active: drain --resume
    Interrupted --> Complete: End (server) or refused resume
    Active --> Complete: End (server)
    Complete --> Cleaned: workspace removed after success
    Interrupted --> Retained: keep state, worktrees and sessions
    Complete --> Retained: keep state/artifacts
    Cleaned --> [*]
    Retained --> [*]
```

- One issue failure restores its checkout, persists the failed outcome, retains
  artifacts, and continues to later issues.
- Ordinary failures set process exit code `1`.
- An environmental fault stalls the run instead of ending it: a limit, outage
  or expired login, an unknown or unavailable model, or a session that cannot
  read the checkout. [Stalls](#stalls) describes how it clears. The process does
  not exit for it.
- Ctrl-C or SIGTERM interrupts the run. Sessions are cut, but each in-flight
  issue keeps its worktree and its harness sessions, and GitHub is not changed
  for it. Ralphie saves the run as `interrupted`, skips cleanup, and exits
  `130`. A git or GitHub mutation that had already started finishes first. The
  run resumes with `drain --resume`.
- End (the run's End control, which the local server drives) is checked before
  long-running boundaries and passed to the running sessions, which are cut.
  Each in-flight issue ends `interrupted`, keeps its worktree, and nothing on
  GitHub changes for it. Ralphie saves state with `runOutcome` `ended` and
  status `complete`, skips cleanup, and exits `130`. An ended run is final: it
  cannot be resumed.
- Any other failure that stops the run before its final state leaves the run
  `interrupted` as well, with its worktrees and sessions saved, so it resumes
  the same way. The process exits `1`.
- Successful completion persists `complete`, then removes that run's workspace
  (after protected-path checks). Cleanup is skipped when the run drains with
  issue failures, fails, or is cancelled, so state and diagnostics remain
  available.

### Stalls

An environmental fault (kinds `transient`, `auth`, `model` and
`checkout_unreadable`) freezes the work instead of failing it. The decision is
recorded in [ADR-0007](adr/0007-environmental-faults-stall-the-run.md).

- The run starts no new issue. Issues already in flight finish on their own.
- The faulted issue freezes with its checkout and its harness session. A stall
  never hands the issue off and never uses up an attempt; labels and comments
  stay unchanged.
- stderr prints `stall started for #<n>: ...` when a fault freezes an issue and
  `stall cleared for #<n>: ...` when it clears. The event log records both as
  `stall` progress events whose `details.fault` names the kind, with
  `resetHint` and `harnessSessionID` when the harness reported them.
- `transient` and `auth` clear by probing automatically, with a backoff that
  starts at 30 seconds, doubles and stops at 15 minutes, or at the reset time
  the harness reports plus one minute. `model` and `checkout_unreadable` clear
  only when you resume the run, and each Resume probes once. A probe that still
  fails keeps the stall.
- When a fault clears, the frozen session resumes by its harness session id. If
  the harness cannot resume it, the step restarts with a fresh session built
  from the same request and the checkpointed checkout.
- A provider stream that ends before its finish reason, such as
  "OpenAI Chat stream ended without finish_reason", is a `transient` fault. The
  step probes and retries instead of handing the issue off.
- A model rejecting image, audio or file content with "Message content supports
  text content only" is a `model` fault too. The error is shown in the stall;
  select a model that supports the needed content and resume. Ralphie does not
  automatically choose a replacement model.
- Provider `unsupported_request` errors (for example, an endpoint rejecting
  `prompt_cache_key`) are `model` compatibility faults. They preserve the frozen
  session and checkout, waiting for a settings change or Resume rather than
  repeatedly sending an incompatible request or handing the issue off.
- A `model` fault also clears when the settings change: once the issue's
  settings name another harness, model or effort for that role, the frozen
  step restarts on it without an attempt.
- Invalid settings stall the run with a `config` fault (`details.fault` is
  `config`). The run starts no new issue until the settings are valid; the
  `config` stall clears on the next change that makes them valid, and the
  workflow re-reads them at a fixed interval while it waits.
- There is no timeout. A stalled `drain` waits until the fault clears or you stop
  the run.
- Stop ends each frozen issue `interrupted` at once. Its worktree is kept,
  nothing on GitHub changes for it, and the run saves `runOutcome` `stopped`.
  End cuts the sessions and exits `130`.

An ordinary issue failure never stops the queue. Ralphie restores the failed
issue checkout, records its outcome, and continues independent issues. Failed
prerequisites are not marked complete, so dependent issues remain blocked.
After draining all reachable work, the run exits with status `1` and an
aggregate partial-failure summary.

Hand-off outcomes also continue the queue. A drained run completes with
status `0`, and the handed-off issue remains open but leaves the intake queue
because it no longer carries the agent-ready label. Inspect the diagnostics,
resolve the findings or split the issue yourself, then relabel it
`ready-for-agent` for a later run. Handed-off issues remain open, so their
dependents remain blocked.

## Run controls and outcomes

A run has four controls, exposed per run through the run-control port that
the local server drives. `drain` uses Ctrl-C and SIGTERM as End.

- **Pause** starts no new issue. An in-flight issue holds before its next
  agent session with its sessions kept, and continues on Resume. Pause is not
  saved, so a restarted run is not paused.
- **Resume** clears a pause. It is rejected while stopping.
- **Stop** (graceful, final) starts nothing new. Progressing issues finish, and
  then the run ends. A stop on a paused run thaws it, so held issues finish.
  Pause and Resume are rejected once a stop is accepted. A stop is saved in
  `state.json` as `stopRequested`. Blocked issues stay pending for a later run,
  and the workspace is kept.
- **End** (hard) cuts sessions and polls now. Issues end `interrupted`, the
  workspace is kept, and GitHub is untouched except for a mutation already in
  progress.

Each run records how it ended in `state.json` as `runOutcome`:

| `runOutcome` | Meaning | Process exit |
| --- | --- | --- |
| `drained` | The queue ran out; the run ran to completion. | `0`, or the failure status |
| `stopped` | A graceful stop let the in-flight issues finish. | `0` |
| `ended` | End cut the run; in-flight issues are `interrupted`. | `130` |

Run state is version `20`, and only the current version resumes: a run saved by
another version is ended at startup with a notice.

- Version `17` is the first to carry `runOutcome`, `stopRequested` and the
  `interrupted` issue outcome.
- Version `18` adds `issueSettings`: one entry per issue start, in start order,
  with the issue-scoped settings that issue ran with as resolved values (see
  [Configuration](configuration.md#when-a-change-applies)). The event log
  records the keys that changed between one start and the next.
- Version `19` replaces the single `activeIssue` with `inFlight`, one record
  per issue in flight, adds `runSettings`, and gives an ended run its `reason`.
- Version `20` is the write-ahead-intent recovery contract
  ([ADR-0009](adr/0009-interrupted-runs-resume-from-saved-state.md)); the
  GitHub mutations it records are listed under
  [Write-ahead intents](#write-ahead-intents).

## Hand-off handling

A validated hand-off decision is not an ordinary failure. Ralphie
persists the summary, evidence, questions, and issue
freshness metadata in the run artifacts, keeps the issue open, and continues
with later work.

The labels and comments a hand-off publishes are described under
[Hand-offs](workflows.md#hand-offs). They are published after recording the
outcome and before moving to the next issue. The comment carries a hidden
`ralphie:hand-off` marker, so a retry updates it instead of posting another.
Issues held back by open
blockers reported by queue scheduling, are recorded as
skipped and change nothing on GitHub. A hand-off publishing failure fails the
run; the issue keeps its labels and a later run re-evaluates it from scratch.

When an executor session asks for a hand-off, Ralphie first persists the
bounded request, clean checkpoint, and issue freshness fingerprint. Exactly one
fresh read-only hand-off verification session verifies that request before the next artifact,
Git, or GitHub mutation. Only a `hand_off` verifier disposition confirms
it; actionable and already-resolved dispositions continue the original flow.
The confirmed decision is persisted before recovery writes a bounded binary-safe
patch and decision diagnostic, then restores and verifies the exact clean
checkpoint. A verifier or recovery interruption retains the pending hand-off so a later
attempt can retry verification or recovery without rerunning completed agent
work. The saved decision and pending hand-off are reused only when live `updatedAt` and
comment freshness metadata exactly match; a changed or invalid fingerprint
removes both atomically before routing continues.

```mermaid
stateDiagram-v2
    state "Issue in progress" as IssueInProgress
    state "Recoverable stop" as RecoverableStop
    state "Artifacts retained" as Retained
    state "Workspace cleaned" as Cleaned

    [*] --> Active: Start
    Active --> IssueInProgress: Dequeue issue
    IssueInProgress --> Active: Persist outcome and queue
    IssueInProgress --> RecoverableStop: Failure or interruption
    Active --> Complete: Queue empty
    Complete --> Cleaned: Remove workspace after success
    RecoverableStop --> Retained: Keep workspace
    Retained --> [*]
    Cleaned --> [*]
```

Hand-off recovery diagnostics use the same issue directory and contain
`changes.patch` plus `metadata.json` under a fingerprint-bound
`hand-off-<id>/` directory. The patch includes tracked staged and unstaged
changes as well as untracked files. Matching diagnostics are reused within the
run; a fresh fingerprint receives a distinct directory. Diagnostics are
published atomically before the exact checkpoint is restored and verified.

## Interruption and recovery

An interrupted run (Ctrl-C, SIGTERM, or any failure that stops it before its
final state) is saved as `interrupted`. It keeps its run id, its workspace (the
clone and each in-flight issue's worktree), the harness sessions of its
in-flight issues, and its queue. Nothing is restored or discarded.

### Resuming

```bash
ralphie drain owner/repo --resume
```

- **An interrupted run blocks a plain drain.** `ralphie drain owner/repo`
  fails, exit `1`, and names the run until it is resumed. Resuming is never
  automatic. Another process cannot start a new run in the meantime: the
  interrupted run is the repository's active run, is never pruned, and holds its
  issues.
- **`--resume` continues that run** under its own run id, and its own
  workspace. It fails when the repository has no interrupted run.
- **Startup settles unfinished runs first**, while the run-history lock is held.
  A run still `active` belongs to a process that died, so it counts as
  interrupted. A run that cannot resume is ended with a notice naming the reason:
  one saved by another state version (state is never migrated), one whose saved
  state cannot be read, or one whose branch no longer matches the one it
  started on. When several remain, the newest is kept and the others are ended as
  superseded.

### Server runs

`ralphie run` hosts the same runs. Its startup settles unfinished runs as
`drain` does, and lists interrupted ones without starting them. Each run is
resumed or ended by request (`POST /api/runs/:id/resume` or `/end`). Stopping the
server interrupts every live run, so a later start finds it interrupted.

The live stream (`GET /api/stream?run=<id>`) sends server-level changes (run
status and phase, interrupted runs, repository changes, stalls and the
`server-stopping` notice) and the viewed run's persisted records. Each record's
SSE `id` is its line index in `events.jsonl`. An unterminated final line is still
being written, so it is ignored until its newline lands. `Last-Event-ID` replays
from the log after that index, then tails it. A stall shows as a record with stage
`stall`, and as a `stall` change for every client while it happens. The stream
sends `: ping` every 15 seconds and `retry: 2000`, and it closes after
`server-stopping`.

Run history pages are read at `GET /api/runs/:id/events?from=<index>&limit=<n>`.
`next` is the index to request next. In `GET /api/runs?repository=<owner/repo>`,
each finished run carries a `summary`: its outcome, start time (the first
record's), end time (the state's last update), delivered, awaiting-merge and
hand-off counts, and the usage summed over its session `usage` events. The
outcome and counts are absent when the saved state cannot be read.

### What resume re-reads and what it trusts

Saved state is trusted only for what Ralphie alone knows: the run, its queue,
each issue's step, its checkpoint, its harness session ids, and the settings it
ran with. Everything external is re-read live:

- Each in-flight issue is refreshed. A closed issue, or one that lost a required
  label, leaves the run: its worktree is removed and the draft pull request is
  left alone. A delivery pull request merged or closed since the save takes the
  same path as an earlier run's pull request. An open draft pull request is
  adopted when its delivery branch holds only Ralphie's commits (see
  [Orphaned drafts](#orphaned-drafts)); its issue then restarts review from the
  adopted head with fresh budgets, and no session repeats the implementation.
- Each in-flight issue keeps the issue-scoped settings it started with (ADR-0010).
  The run keeps its intake, hand-off labels and triage from its first start. The
  next issue to start diffs against the last saved start, so the changed-keys
  event is not repeated after a resume.
- The worktree's HEAD is compared with the one saved. A missing or mismatched
  worktree is rebuilt at the issue's saved base, and its step restarts from that
  checkpoint.
- Queue admission resumes only after every saved in-flight issue has been
  picked up. Issues that already have an outcome, or completed, are not queued
  again.

### Sessions

Each session's harness id is saved as soon as its outcome is known. A resumed
issue's first session of each role (other than a read-only one) continues the
saved session by id. When the harness cannot resume it, the step starts a fresh
session. Neither path uses an attempt or a review round, which the executor
spends.

### Write-ahead intents

Every GitHub mutation Ralphie makes is recorded as an intent in the issue's
artifacts before it is sent, and the intent is cleared once it returns (ADR-0009).
The intents are: opening the draft (`pr-open`), posting a round's review
(`pr-review`), marking the draft ready (`pr-ready`), merging (`pr-merge`),
enabling auto-merge after a policy refusal (`pr-auto-merge`), closing the issue
(`issue-close`), and posting a hand-off (`hand-off`).

Before an intent is sent, Ralphie asks GitHub whether it already landed:

- `pr-open`: a pull request on the delivery branch is open.
- `pr-review`: a review carries the round's hidden marker for this head.
- `pr-ready`: the pull request is ready, or merged.
- `issue-close`: the issue reads closed.

A landed mutation is not sent again; its result is taken from GitHub. Merge
requests are reconciled by the merge read that auto delivery makes before it
acts, and hand-off comments by their marker, so those two repeat as a no-op.
The check runs whether or not an intent survived, because a round's review can
reach GitHub from a run whose state was never saved.

### Orphaned drafts

An open draft pull request on `ralphie/issue-<n>` is adopted when, since the
merge base with the base branch, every commit on the delivery branch is a merge
or carries a `Ralphie-Run:` trailer. The adopted head is the candidate: it is
verified and reviewed on both axes, its checkout is rebuilt from origin, and the
existing draft is marked ready on approval. Review fixes are committed on top of
it, so no published commit is rewritten. Any other commit hands the issue off
with the draft linked, and nothing is implemented again.

A delivery branch on origin with no draft is a push whose draft never opened.
It is adopted by the same rule, and Ralphie opens the draft before the review
runs. A branch with any other commit is handed off with the branch linked.

Adoption also replaces rebuilding a resumed worktree from its saved base: an
adopted issue's checkout is built at the pushed head, so its candidate commits
are reused rather than implemented again.

### Known limits

- The server does not settle or report interrupted runs of a repository that is
  no longer tracked; they stay on disk until the repository is tracked again or
  the history is pruned.

A review round that posted before a crash and whose round restarts on resume
may be posted again if the rebuilt candidate commit has a different sha, since
the review's marker names the head. Review rounds before the crash are not
restored from the artifacts; they are re-reviewed from the checkpoint or adopted
head.

Candidate pushes are not under an intent. A repeated push of the same commit is
a no-op on the remote, and a different one is refused as non-fast-forward.

### Crashes

A hard crash (a killed process or a power loss) leaves the run `active` on disk
with the last state saved before the crash. The next start treats it as
interrupted, as above. Candidate commits created during review are not in the
saved state until their step is saved, so the rebuilt worktree may be behind the
last commit. Verified candidates pushed to the delivery branch are retained.
Inspect the draft pull request and retained diagnostics before resuming when the
crash happened during review.

Completed issues are already closed and no longer selected. Inspect the retained
`state.json` and artifacts before resuming or deleting them if the failure needs
investigation. The headless `drain` can only resume an interrupted run: to end
one without continuing it, use the server's End control, or inspect and remove
its state by hand.

Native hierarchy and dependency scheduling reads require `github.com`;
GitHub Enterprise Server is not supported. An unavailable endpoint or missing
read permission leaves the dependent issue blocked with an actionable error.
See [Workflows](workflows.md#platform-support-for-native-sub-issues-and-dependencies).

## Cleanup

Ralphie removes only the run's `<workspace>/<run-id>/` directory before
preparing the run, after protected-path checks, and again after a successful
run. This deletes its clone and remaining issue worktrees; run history is outside the workspace and is not touched.
Cleanup is skipped when the run drains with issue failures, fails, or is
cancelled, so the clone and any unfinished issue worktrees remain available.
Finished issues' worktrees are removed even if another issue failed. Run history is cleaned
up separately, per repository (see [State and artifacts](#state-and-artifacts)). Use a path dedicated to Ralphie; see
[Safety](safety.md) for the destructive workspace contract.

## Reporting problems and background repairs

Use **Report a problem** on a live/interrupted run or a History replay. An
issue selection scopes the diagnostic events to that issue. Collecting a preview
is local: it does not create an issue or start a model. Add an optional description,
review the exact bundle, then choose **Report issue** or **Fix in background**.

The bundle includes Ralphie's version and build commit, run/issue identity, run
summary, harness/model assignments and recent progress records. Config documents,
environment variables and arbitrary progress details are excluded. Prompts and
transcripts are excluded unless explicitly selected. New `session_started`
events include the original submitted prompt; older runs may not contain it. Common credential patterns,
credential-named fields and home-directory usernames are redacted before saving.
Redaction is best effort; check the preview before sharing private code or logs.
The complete serialized bundle is capped at 40,000 characters. The collector
filters by issue and transcript preference before selecting the newest matching
records, so unrelated sessions cannot displace the selected issue's evidence.
Large summaries use a bounded preview; oversized harness assignments are omitted.
The bundle shows when any evidence or metadata was truncated. Changing the
description or transcript preference requires a fresh preview.

Report issue needs authenticated `gh`, but no source checkout or harness. It
creates an issue in `beremaran/ralphie`. Fix in background additionally uses an
installed, authenticated Claude Code, Codex or OpenCode CLI. The run's implementer
assignment preselects its harness and model; these can be changed before starting.
Claude Code and Codex use safe unattended editing. OpenCode requires full
permissions, stated beside the action. Repair uses the chosen provider and model
quota; the action explicitly opts into that usage.

A repair creates its issue first, clones Ralphie's current default branch into a
managed checkout, and creates a fork when the GitHub account lacks upstream push
access. The harness edits source; deterministic services stage the candidate and write
its complete binary-capable patch, including new and deleted files, to an excluded
review evidence file. Separate read-only Standards and Spec sessions read that
file and the affected source without needing shell access. Evidence is removed
after review, including when a reviewer rejects the change. Deterministic services run `bun install --frozen-lockfile` and `bun run
check`, commit and push a dedicated branch without force, and open an upstream PR.
Repairs never auto-merge or publish a release. Failed repairs preserve their local
evidence and show the issue link if creation succeeded. Missing credentials or a
missing harness appear as a failed job rather than a successful repair.

**Reports & fixes** in the sidebar lists persisted stages, errors, issue links and
PR links. Closing the browser does not stop a repair. The server serializes repair
jobs separately from repository runs. Stopping the server cancels sessions and
verification; on restart any queued/running jobs become interrupted, with evidence
and links retained. They do not silently restart or incur more model usage.

Reports live in `reports/` beside the state directory's `runs/`; managed source
checkouts live in its sibling `repair-workspaces/<report-id>/`. They are independent
of run-history deletion and retention. Report-only jobs do not create a checkout.
Repair checkouts are retained for inspecting failures and can be removed manually
when no repair job is running.

The authenticated local API exposes `GET /api/reports`, `POST /api/reports/preview`
(`runId`, optional `issue`, `description`, `includeTranscripts`), and
`GET /api/reports/:id` / `POST /api/reports/:id` (`action: report|fix`, with `harness`
and optional `model` for a fix). Action submissions return 202 and are idempotent
for an already-submitted report. Only a server-generated, persisted preview can
be submitted; the action body cannot replace its diagnostics.

### Session exhaustion recovery

When a harness invocation times out or reports that its model context is too
large, Ralphie starts a fresh conversation with the original task in the same
checkout. The recovery prompt asks it to inspect and preserve existing work.
It does not replay the exhausted conversation. This applies to all roles,
including reviews and hand-off verification, and allows at most two recovery
invocations per session request. Structured results still have to validate.
Recovery notices appear in the session transcript. Each invocation retains the
configured timeout and spend cap; these are not aggregate session limits.
Cancellation and unrelated provider or configuration failures do not trigger
this recovery. After recovery is exhausted, normal failure handling applies.
