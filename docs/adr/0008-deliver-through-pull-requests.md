---
status: accepted
---

# Deliver through pull requests, merged by Ralphie when allowed

Until 1.0 Ralphie squashed each approved issue into one created commit and
pushed it straight to the configured branch, so reviews and the fixes that
answered them never left the machine, and parallel issues in one repository
had no place to meet. Delivery is now through pull requests only; there is no
direct-push mode.

Each issue gets the branch `ralphie/issue-<n>`, based on the repository's
configured branch. The name carries no title slug, so a later run, or a run
resumed after a restart, finds the issue's pull request without stored state.
Ralphie opens a draft pull request once the first candidate passes
verification. Each review round posts one `COMMENT` review combining both axes,
with located findings as inline comments; GitHub does not let a pull request's
author approve or request changes on it, so the verdict lives in the review
body. Fixes land as further commits, so candidate commits are now pushed. On
approval the draft is marked ready for review.

The per-repository `merge` setting decides what happens next. With `auto`, the
default, Ralphie waits for required checks while the issue keeps its slot,
hands red checks to a fixer within the review-round budget, and merges the
moved base into the branch (never rebases, so every push stays non-force),
sending conflicts to a fixer, verification and one review round. It then
squash-merges with the implementer's message, or uses a merge commit if the
repository disallows squash. If GitHub refuses for a policy reason Ralphie
cannot satisfy, it enables native auto-merge, and failing that leaves the pull
request to a human. A merge counts only when the pull request reads as merged
and the base contains the commit; then Ralphie closes the issue, and dependent
issues can run in the same run. With `human`, Ralphie stops at a ready pull
request and the issue is awaiting merge.

## Consequences

- An issue with an open Ralphie pull request is awaiting merge: it is not
  scheduled, and it does not count as closed for its dependents. A later run
  closes the issue of a merged pull request (closing keywords only fire on the
  default branch) and hands off `ready-for-human` when the pull request was
  closed unmerged, instead of implementing it again.
- A `human` repository never has an issue closed without a person: a proven
  no-change resolution is handed off `ready-for-human` with the verifier's
  evidence, where `auto` closes it directly. No-change resolutions never open a
  pull request.
- A hand-off after the draft opened leaves the draft open and links it.
  Movement on the delivery branch that Ralphie did not make hands the issue
  off rather than retrying over someone else's work.
- Ralphie keeps no ownership after its run: review comments and conflicts that
  arrive later are the human's.
- The base branch still gets one commit per issue when squash is allowed, but
  ADR-0003's single created commit no longer holds for the delivery branch.

> **Amended by ADR-0009.** Only a ready pull request makes an issue awaiting
> merge. A draft that no live run owns is adopted by the next run when every
> commit on its delivery branch is Ralphie's, and handed off otherwise.
