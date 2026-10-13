---
status: accepted
---

# Environmental faults stall the run instead of halting it

ADR-0004 made a usage limit, an expired login, an unavailable model or an
unreadable checkout halt the run and exit, so an operator could rerun it later.
That worked when one process ran one queue from a terminal. In 1.0 a long-lived
server runs several repositories, each run works several issues at once, and
nobody is necessarily watching. Exiting would throw away the in-flight work
and leave nothing to resume. Handing the issue off is still wrong for the same
reason as before: nothing is wrong with the issue.

So an environmental fault now stalls the run. The run stops starting issues,
lets the issues already in flight finish or stall on their own, and tells the
user. The issue that hit the fault keeps its checkout and its frozen harness
session. When the fault clears, the same session resumes; if the harness can no
longer resume it, the failed step restarts from the issue's checkpoint with a
fresh session. A fault never hands the issue off and never consumes an attempt.

Ralphie detects recovery per run. `transient` and `auth` faults are probed
automatically with backoff, or at a reset time the harness reports. A `model`
fault clears when the configuration changes or the user resumes the run, and
`checkout_unreadable` only when the user resumes it. There is no timeout: a
stalled run waits until it recovers or the user stops it. The headless entry
point waits too, so exit code `75` goes away.

## Consequences

An unattended run can sit stalled indefinitely instead of failing loudly; the
UI is responsible for making a stall visible. Runs that share a harness or a
GitHub login each detect and probe the same fault independently.

> **Amended by ADR-0010.** Invalid settings at an issue's start, or a harness
> that fails the startup checks then, add a `config` fault. It clears when the
> settings become valid again. A stalled issue takes the current settings when
> it resumes, so a configuration change can clear a `model` fault.
