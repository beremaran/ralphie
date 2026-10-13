---
status: accepted
---

# Settings are fixed per issue, not per run

Before 1.0 a run resolved its configuration once at startup and used it to the
end. A server's runs can last hours, and the config editor saves while they
work, so a run now takes the current settings each time it starts an issue.
That issue keeps its **issue settings** (approval, harnesses, roles, limits,
skills, verify and merge) through every attempt and review round. Settings
that shape the run itself (workspace, branch, intake, triage and labels) stay
fixed from run start. A change to them applies from the next run. Concurrency,
`maxIssuesInFlight` and history retention are read every time they're used.
Lowering a limit stops new starts and never stops an issue in flight.

Ralphie re-reads the settings at each start, including in a headless drain,
where `--set` is applied on top again. If the settings are invalid, or name a
harness or option this run hasn't passed the startup checks for (only the new
parts are checked, and results are cached for the run), the run stalls with a
`config` environmental fault (ADR-0007). It doesn't keep the previous settings
or halt. The fault clears on the next change that makes the settings valid. An
invalid `config.yaml` stalls every active run, and an invalid repository file
stalls only that repository's run. At startup both are still hard errors.

## Considered options

- **Keep the previous settings and report it.** Rejected because it quietly
  runs settings the user just tried to replace.
- **Halt the run.** Rejected because it contradicts ADR-0007.

## Consequences

- Each issue's issue settings are saved in run state as resolved values, so
  an interrupted run resumes in-flight issues with them (ADR-0009). Issues not
  yet started take the current settings. The event log records which keys
  changed whenever an issue starts with different settings from the previous
  issue.
- An issue frozen by a stall takes the current settings when it resumes. If
  the failed step's harness or model changed, the step restarts from its
  checkpoint with a fresh session and doesn't use an attempt. This is how
  ADR-0007's `model` fault clears through a configuration change.
- Different issues in one run can run with different settings, so the UI has
  to show each issue's settings and which scope each key applies to.
