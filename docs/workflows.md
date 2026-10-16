# Workflows

This page is for operators and contributors who need to understand how Ralphie
routes issues, implements work, and delivers the
result. It is the authoritative description of workflow semantics and diagrams;
see the [documentation index](README.md) for setup, CLI, safety, and recovery
references.

> [!CAUTION]
> Ralphie pushes verified candidates to delivery branches and opens draft pull requests. Read the
> [safety model](safety.md) and validate against a repository you control before
> enabling delivery mutations.

## Routing overview

### Intake

Ralphie processes open issues that carry the label `labels.ready-for-agent`
maps to (default `ready-for-agent`) and every label listed in
`intake.requireLabels`. These filters select work to execute; native blockers
are read regardless of their labels or repository.

### Native blocker eligibility

Native GitHub `blocked by` relationships are the source of truth for whether
an agent-ready issue can start. This applies to manually created links and
Ralphie-created links; body text is not a scheduling dependency. Intake filters
select work to execute, not which blockers count.

- Every open native leaf blocker prevents execution, regardless of its labels,
  inclusion in the run, or repository. Reading a blocker does not schedule it.
- A leaf blocker releases its dependents when it is closed, including closure
  as `not planned`. A tracking blocker resolves to its open leaf descendants;
  closing its children releases dependents while the tracking issue stays open.
- Fetch native blockers and their current states immediately before starting
  each issue. Reconsider blocked issues after each issue finishes. Changes
  during an active session take effect at the next scheduling decision.
- An unreadable blocker prevents execution of its dependent; report the
  inaccessible relationship rather than assuming it is satisfied.
- Continue other eligible work. When nothing can start, report each blocked
  issue and its blockers, leave labels unchanged, and finish without polling.
  Dependency cycles also prevent execution and are reported. A later invocation
  checks again.

### AFK triage

Off unless `triage.enabled` is `true`. Before the queue starts, Ralphie runs one
read-only `triager` session per issue that is not agent-ready yet, in three
buckets only: issues with no triage state label, issues labelled
`labels.needs-triage`, and `labels.needs-info` issues whose reporter commented
after the last `## Triage Notes` comment. Issues with several state labels are
left to a human, and `intake.requireLabels` still narrows the set.

The session runs the vendored `/triage` skill under an overlay that skips the
maintainer steps and grilling. It returns one outcome, and Ralphie applies it:

- `promote`: Ralphie posts the Agent Brief (after the AI disclaimer), moves
  the issue to `labels.ready-for-agent`, and the issue is implemented later in
  the same run like any agent-ready issue.
- `needs_info`: handed off to `labels.needs-info` with the Triage Notes
  template (see [Hand-offs](#hand-offs)).
- `ready_for_human`: handed off to `labels.ready-for-human`.
- `already_implemented`: a fresh resolution verifier must prove it. Only then
  does Ralphie comment where the behavior lives and close the issue as
  completed. If the verifier disagrees or fails, the issue is handed off to
  `labels.ready-for-human` instead.

Triage never rejects a request: it cannot apply `wontfix` and never writes
`.out-of-scope/`. A triage session that fails marks only that issue failed.

### Issue execution

Every agent-ready issue starts with an implementer session. Pending hand-offs
resume first, and a fresh recorded hand-off decision is reused without implementing.
Scheduling dependencies are checked deterministically before issue execution.
A no-change implementation requires fresh resolution-verifier proof; an unresolved
verdict retries implementation while attempts remain.

```mermaid
flowchart TD
    A[Open GitHub issue] --> Q{Native blockers closed and readable?}
    Q -->|Yes| C[Implementation session]
    Q -->|No| W[Keep pending, continue other work, report if still blocked]
    C -->|needs_attention| Y[Verify hand-off, swap triage label, continue queue]
    C --> D[Deterministically stage changes]
    D -->|Changes present| V[Configured verification]
    V -->|Passed| E[Commit and push delivery branch, open draft PR, review both axes]
    V -->|Command failed| R[Resume implementer with /diagnosing-bugs]
    R --> D
    D -->|No changes| N[Fresh structured resolution verification]
    N -->|Resolved with evidence| O[Close issue as completed]
    N -->|Unresolved, attempts remain| C
    N -->|Attempts exhausted| Y
    E -->|Approved| F[Reverify approved tree]
    E -->|Changes requested| G[Resume implementer with /implement]
    G --> D
    E -->|Review rounds exhausted| H[Preserve diagnostics and restore checkout]
    H --> X[ready-for-human implementation_exhausted hand-off]
    F --> M[Mark PR ready for review]
    M --> P[Awaiting merge, issue stays open]
```

## Implementation workflow

1. Create `ralphie/issue-<n>` from the configured `branch` and capture its clean commit as the issue checkpoint. Existing remote delivery branches are refused rather than overwritten.
2. Ask a fresh `implementer` session to run the vendored `/implement` skill
   (which drives `/tdd`) with an overlay: do not commit, leave changes in the
   working tree, skip the closing code review. The session must return
   `{status: done | needs_attention, summary, commitMessage, needsAttention?}`;
   prose or premature model termination is not completion. The literal
   `needs_attention` status is a hand-off request, which Ralphie routes through
   hand-off verification rather than treating it as a failure. The latest issue comment that starts
   with `## Agent Brief` is the contract: it is included in full and is exempt
   from comment trimming, with the body and other comments as background.
   Without a brief the issue body is the contract.
3. Stage every change deterministically and capture the exact staged diff.
4. Run deterministic verification: the checkout's pre-commit hook, when it
   has an executable one (honouring `core.hooksPath`), then the configured
   `verify` commands, when any. A hook that reformats and restages files
   changes the tree the rest of the gate verifies. If the hook or a
   command exits non-zero, resume the implementer's session with
   `/diagnosing-bugs` and the bounded output, then restage and retry up to
   `limits.verificationFixes` times (default five). See
   [Fix sessions](#fix-sessions). If the commands still fail after the last
   repair, the issue is not retried: it ends in a `ready-for-human` hand-off
   with reason `implementation_exhausted` (see [Hand-offs](#hand-offs)).
5. After verification passes or is skipped (no pre-commit hook and no `verify`
   commands), commit the candidate and confirm a non-force push to the delivery
   branch. Every commit carries a `Ralphie-Run: <run-id>` trailer. Open a draft PR
   with the implementer's subject as its title and summary plus `Closes #<n>` as
   its body, through the AI disclaimer. No labels are applied. Ralphie's commits skip the
   repository's commit hooks, because the gate already ran the pre-commit
   hook on the same tree.
6. Run the review gate: a standards reviewer and a spec reviewer start in
   parallel as read-only sessions on the checkpoint-to-candidate range, using
   the vendored `/code-review` axes. Reviewers cannot run Git (see
   [Safety](safety.md#agent-and-mutation-boundaries)), so Ralphie puts the
   fixed point, commit list and range diff in each prompt. A range diff over
   100,000 characters is truncated in the prompt, so Ralphie also writes the
   full commit list and diff to `.ralphie-review/candidate-diff.txt` in the
   checkout (listed in `.git/info/exclude`, so it can never be staged), names
   that path in both prompts and tells the reviewers to read it whole with their
   Read tool before judging; the file is removed when the reviews end. The
   standards reviewer gets the repository's standards sources (`AGENTS.md`, `CLAUDE.md`,
   `CONTRIBUTING.md`, `CODING_STANDARDS.md`, `GLOSSARY.md`, `docs/adr`,
   `docs/agents`) and the smell baseline; the spec reviewer gets the Agent
   Brief, or the issue body when there is none. Each returns structured
   findings and Ralphie computes the verdict. A hard documented-standard
   violation and any missing, partial, wrong or scope-creep spec finding
   block. Smells never block. Each round posts one `COMMENT` review covering
   both axes: `round k: changes requested` or `round k: approved`, with both
   summaries. Located findings are inline comments tagged blocking or non-blocking.
   Findings carry their diff side: deleted lines use `LEFT` and old-file line
   numbers; added or unchanged lines use `RIGHT` and new-file line numbers.
7. If the gate blocks, resume the implementer's session through `/implement`
   with the findings, restage, reverify and push a new commit titled
   `Address review round <k>`, then review again. Every push is confirmed and
   non-force; published candidates are retained in the PR history.
8. Stop after approval or `limits.reviewRounds` review attempts (default five).
   On approval, reverify the tree. A repair changing the approved tree requires
   another verified commit and review round.
9. Mark the draft PR ready for review. With `merge: human`, the issue is
   **awaiting merge**, remains open, and appears with its PR URL in the run
   outcomes and summary. Its dependents remain queued.
10. With `merge: auto`, hold the issue's slot while required checks run. Missing
    required checks remain pending; optional failures do not block. Polling uses
    the injected clock and stops on cancellation. A red required check resumes
    a fixer within the remaining review-round budget, verifies and publishes
    `Fix failing checks`, then runs the ordinary review gate again.
11. Merge a moved base into the delivery branch without rebasing. A clean merge
    is verified before publishing; conflicts go through a fixer, verification
    and another review round. Every merge commit carries the run trailer and
    every push remains non-force.
12. Squash-merge with the implementer's message, or use a merge commit if squash
    is disabled. A GitHub policy refusal enables native auto-merge when
    available, then leaves the PR awaiting merge. Authentication, rate limits
    and outages defer the issue instead of handing it off. A merge completes
    only when GitHub reports the PR merged and its base contains the merge
    commit. Ralphie then closes the issue and reconsiders its dependents in
    the same run. Review exhaustion leaves the PR open and links it from the
    hand-off.

Before scheduling each queued issue, Ralphie looks up `ralphie/issue-<n>` on
GitHub. An open ready PR makes the issue awaiting merge without starting a
session or closing it for its blockers. A merged PR closes the still-open
issue. A closed unmerged PR produces a `ready-for-human` hand-off linking that
PR, so a later run never implements it again.

An open draft is an orphan left by an earlier run. Ralphie adopts it when every
commit on its delivery branch since the merge base is a base merge or carries a
`Ralphie-Run:` trailer (ADR-0009): the branch head becomes the issue's candidate
and goes through verification and both review axes with fresh budgets, and the
existing draft is marked ready on approval. Any other commit, such as a
hand-written one, hands the issue off to `ready-for-human` with the draft linked.

A hand-off after a PR opens leaves it open and links the PR in place of local
patch diagnostics. A foreign push to the delivery branch also hands off to a
human; Ralphie never retries a push over those changes.

When implementation produces no changes, a fresh read-only session must prove
that the current checkout already resolves the issue and return concrete
evidence. With `merge: auto`, Ralphie posts that evidence and closes the issue.
With `merge: human`, it posts the evidence and hands off `ready-for-human`
with reason `already_resolved`; no pull request opens. This policy also applies
to triage claims that the fresh verifier confirms. An unresolved result is
fed back to a fresh implementation session for up to
`limits.implementationAttempts` attempts. Every other terminal failure of
an implementation (an exhausted retry budget, a review loop that repeats the
same blocking findings, a failed session, a timed-out fixer session, a review
fix that changes nothing) ends in an `implementation_exhausted` hand-off, so a failing
issue never returns to the queue unchanged. A timed-out implementer session counts as a
failed implementation attempt: a fresh session retries, told that its
predecessor timed out and may have left edits, while
`limits.implementationAttempts` remain, and the last timeout hands off
`ready-for-human`. A fixer timeout hands off directly without a retry. A run
interrupted by a stop request is not a failure and hands nothing off. If the review budget is
exhausted, Ralphie preserves the patch and review diagnostics, restores the
clean checkpoint, verifies its branch and HEAD, and returns a `ready-for-human`
`implementation_exhausted` hand-off identifying the preserved diagnostics.

Agent session failures (a harness error, timeout, or result that never
validates) in the resolution verifier or hand-off verification are handled like implementation failures: the issue becomes a
`ready-for-human` hand-off (reason `needs_human_judgment`) with preserved
diagnostics, so it does not re-enter the queue unchanged. Checkout, repository
invariant and GitHub errors are not session failures; they fail the issue and
the next run retries it, as does any failure after a stop request. A hand-off
whose verifier session failed stays pending and is resumed by the next run.

A session failure that is environmental is not a hand-off either. A rate,
usage, session or quota limit (for example Claude's "You've hit your session
limit"), an overloaded or unavailable provider (429, 5xx), a network error,
exhausted credits, an expired login, an unknown or unavailable model, or a
session reporting that it cannot read the checkout says nothing about the issue.
The run stalls: the issue freezes with its checkout and harness session, nothing
new starts, and the run clears the fault and resumes the session once it can.
Labels and comments stay untouched, and no attempt is used. See
[Stalls](operations-and-recovery.md#stalls) for how each kind clears. Model and
unreadable-checkout faults during AFK triage stall the run in the same way,
before any decision is applied to the affected issue.

Every structured session may set `checkoutUnreadable` in its result to report
that it could not read the checkout's files at all. Ralphie treats that as the
`checkout_unreadable` failure above, never as a hand-off: a review,
verification or triage that cannot see the checkout would decide blind, and
the reporter cannot fix a session's tooling. Sessions are told never to cite
their own tools or access as hand-off evidence. Definite failures (an invalid or never
validating result, refused access, a session timeout, real
work that did not succeed) still hand off.

### Fix sessions

Fixes continue the implementer's own session, so the agent keeps the context it
built. The `fixer` role resumes it on the same harness. A fresh `fixer` session
starts from the issue, the current diff and the findings instead when:

- resuming fails (the harness error is reported as an info event, not a failed
  stage);
- the implementer reported no session id;
- the `fixer` role runs on a different harness than the implementer;
- the session is near its context limit. Harnesses do not report context use,
  so Ralphie estimates it from the prompt and reply sizes and switches at about
  400,000 characters.

The session that did the last fix is the one the next fix continues. The
`limits.verificationFixes` and `limits.reviewRounds` budgets count fixes the
same way in both modes. Exhausting `limits.verificationFixes` ends in the
`implementation_exhausted` hand-off; exhausting `limits.reviewRounds` preserves
review diagnostics, restores the checkpoint, and uses the same hand-off.

The boundary between agent work and deterministic operations stays explicit
throughout the loop:

```mermaid
sequenceDiagram
    participant R as Ralphie
    participant GH as GitHub
    participant G as Git
    participant P as Harness

    R->>G: Capture clean branch checkpoint
    R->>G: Verify destination and remote base
    R->>P: Start fresh implementation session
    P-->>R: Edit the checkout
    R->>G: Stage all changes and read exact diff

    alt Changes present
        loop Until approved or review rounds exhausted
            R->>G: Run pre-commit hook and verify commands (when any)
            opt Verification command fails and repair budget remains
                R->>P: Resume implementer with /diagnosing-bugs
                P-->>R: Update the checkout
                R->>G: Restage and rerun verification
            end
            R->>G: Create local candidate commit
            R->>G: Push the candidate to the delivery branch without force
            R->>P: Start standards and spec review sessions
            P-->>R: Return findings; Ralphie computes the verdict
            opt Changes requested and budget remains
                R->>P: Resume implementer with /implement
                P-->>R: Update the checkout
                R->>G: Restage changes and read exact diff
            end
        end
        R->>G: Reverify the exact approved staged tree
    alt Review approved
            R->>GH: Mark the draft pull request ready for review
            alt merge: auto
                R->>GH: Wait for required checks and merge the pull request
                R->>GH: Confirm the merge landed in the base
                R->>GH: Close issue as completed
            else merge: human
                Note over R,GH: Issue stays open, awaiting merge
            end
        else Review budget exhausted
            R->>G: Preserve patch and restore checkpoint
            R->>GH: Hand off ready-for-human with implementation_exhausted
        end
    else No changes
        R->>P: Start fresh structured resolution verification
        P-->>R: Return status and concrete evidence
        opt Resolved and merge: auto
            R->>GH: Post the evidence and close issue as completed
        end
        opt Resolved and merge: human
            R->>GH: Hand off ready-for-human as already_resolved
        end
    end
```

## Hand-offs

Anything that needs a human becomes a hand-off, and hand-offs are always on.
Ralphie replaces the issue's triage state label (the issue ends with exactly
one of the five, named by the `labels` mapping), posts one comment that
starts with the AI disclaimer `> *This was generated by AI during triage.*`,
and records a `hand-off` outcome. Because the issue no longer carries the
agent-ready label, the next run's intake skips it until a human relabels it.

| Reason | State label | Comment |
| --- | --- | --- |
| `missing_information`, `conflicting_requirements`, `cannot_reproduce`, `outdated_premise` | `needs-info` | Triage Notes: what was established, what is still needed from the reporter. |
| `implementation_exhausted` (attempts or verification repairs ran out, or the implementation failed terminally) | `ready-for-human` | `## Hand-off` write-up: reason, summary, what was tried, what a human must decide, and the diagnostics location. |
| `external_dependency` reported by a session | `ready-for-human` | Same write-up. |

Exhausted attempts preserve a diagnostic patch and restore the clean checkout
before the hand-off, like the other recovery paths. An open-blocker skip from
queue scheduling is not a hand-off and changes nothing on
GitHub, and neither is a deferral caused by a limit, outage or expired login. The write-up deliberately avoids the `## Agent Brief` heading, which
marks the contract an implementer works from. The recovery details are in
[Operations and recovery](operations-and-recovery.md#hand-off-handling).

## Tracking issues

An issue with native sub-issues is a tracking issue and is never queued,
regardless of Ralphie markers in its body or its children's bodies. Ralphie
never comments on or closes a parent when its children finish, including parents
left open by previous runs. If dependencies remain open after the queue is exhausted,
Ralphie records each blocked issue as a skipped outcome naming its open
blockers and leaves it pending instead of handing it to an agent, then drains
later work and completes the run. Blocked issues remain open and keep their
labels.

Review exhaustion returns a `hand-off` outcome with reason
`implementation_exhausted` and the recovery diagnostic path. Ralphie never
creates child issues or relationships. Diagnostic preservation
or checkpoint restoration/verification failures fail the issue without publishing
a successful hand-off.

### Platform support for native sub-issues and dependencies

Native sub-issues and `blocked_by` dependencies are GitHub REST features used
for scheduling. Ralphie's current GitHub client targets `github.com` only;
GitHub Enterprise Server is not supported. There is no body-link fallback.
Ralphie reads native sub-issue counts, child lists and open dependencies; it
never creates children or relationships. Failed scheduling reads leave the
affected issue blocked and report the failure while other eligible work continues.

To verify the required endpoints before a live run, use read-only requests:
`gh api --method GET repos/{owner}/{repo}/issues/1/sub_issues` and
`gh api --method GET repos/{owner}/{repo}/issues/1/dependencies/blocked_by`.

## Delivery

| Issue checkout | Delivery | Source issue closure |
| --- | --- | --- |
| `ralphie/issue-<n>` from the configured base | Push each verified candidate, open draft PR, post combined reviews, mark ready on approval | Remains open, awaiting merge; dependents stay queued. |

The delivery path never uses force. A push rejection is authoritative: the
created commit and artifacts are retained, the run halts, and a later run
re-evaluates the still-open issue from a fresh checkout. Inspect the retained
workspace before the next run removes it.

## Queue behavior

Issues run in parallel up to two caps. `concurrency` (per repository, default
`1`) limits the issues one run has in flight, triage included. `maxIssuesInFlight`
(global, default `4`) limits the issues in flight across every run in the
process, through one slot pool that all runs share. Slots go first come, first
served, and both caps are read at each scheduling decision. Lowering a cap
stops new starts only; an issue already in flight keeps running.

Eligible issues start in queue order. An issue is eligible when every native
blocker is closed. With the default `created:asc` sort, that means oldest first.
When an issue's pull request merges and its issue closes, its dependents become
eligible within the same run. A dependent of an issue that is awaiting merge
stays queued, and the run's summary records it as skipped, naming the blocker
it waits on. The
run ends when nothing is in flight and nothing is eligible. When no branch is
configured, Ralphie uses `main` when it exists and otherwise `master`.

For command syntax and all defaults, see the [CLI reference](cli-reference.md).
For workspace, Git, and GitHub guardrails, see [Safety](safety.md). For
interruption and failure boundaries, see
[Operations and recovery](operations-and-recovery.md).
