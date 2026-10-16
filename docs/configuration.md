# Configuration

Ralphie reads its settings from a YAML file instead of command-line flags. This
page is the authoritative reference for the file location, every key, its
default, and how settings are layered. Return to the
[documentation index](README.md) for reading paths, and see the
[CLI reference](cli-reference.md) for the few options that remain on the
command line.

## Files

Configuration lives in one directory:

```text
config.yaml                    global settings and defaults for every repository
repos/<owner>/<repo>.yaml      one file per tracked repository
```

Ralphie uses the first of these directories that applies:

1. The directory given with `--config <dir>`.
2. `$XDG_CONFIG_HOME/ralphie`, when `XDG_CONFIG_HOME` is an absolute path.
3. `~/.config/ralphie`.

There is no built-in fallback: when `config.yaml` is missing, Ralphie stops at
startup, names the path it looked for, and points at `ralphie init`. `init`
writes a commented starter `config.yaml` (global and overridable keys only),
creates an empty `repos/` directory, and prints how to add repositories. It
never overwrites an existing `config.yaml`. An empty file is valid and means
"all defaults".

### Tracked repositories

A repository is tracked exactly when `repos/<owner>/<repo>.yaml` exists. The
file may be empty. Matching is case-insensitive, so `ralphie ACME/API` uses
`repos/acme/api.yaml`. Ralphie refuses a repository that is not tracked and
names the file to create.

- Two files that differ only in case (`repos/Acme/Api.yaml` and
  `repos/acme/api.yaml`) are an error that blocks both repositories.
- Any other `.yaml` or `.yml` file under `repos/` (a `.yml` extension, a file
  nested deeper, a file directly in `repos/`) is an error. Files that are not
  YAML, such as a `README.md`, are ignored.

### Editor schemas and the modeline

`ralphie init` starts `config.yaml` with a `yaml-language-server` modeline, so
editors using the YAML language server validate and complete the file:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/beremaran/ralphie/v<version>/schema/config.schema.json
```

`<version>` is the running Ralphie version. Repository files use
`schema/repository.schema.json` at the same tag. Both schemas are committed
under `schema/` and generated from the file schemas. Ralphie rewrites a
Ralphie modeline from another version to the running one and never touches a
modeline that points elsewhere.

### Saving through the local server

The config API edits the raw text of `config.yaml` and each repository file.
It validates the file's own schema and the effective settings after layering.
Global edits are checked against every tracked repository, including label
clashes introduced by an override. Repository names that collide ignoring
case are errors on both files. Invalid documents remain readable for repair.

Saves are allowed while runs are active. Validation and save responses list
each changed key's scope according to ADR-0010:

| Scope in the response | Keys | Applies |
| --- | --- | --- |
| `next-run` | `workspace`, `branch`, `intake.*`, `triage.*`, `labels.*` | Next run |
| `next-issue` | `approval`, `harnesses.*`, `roles.*`, `limits.*`, `skills.*`, `verify`, `merge` | Next issue started |
| `now` | `maxIssuesInFlight`, `concurrency`, `history.*` | Next use |

An issue already in flight keeps the settings it started with. Saving does
not itself start, pause or restart a run. The server preserves raw comments
and formatting; on save it updates an existing Ralphie modeline to the
running version, leaves a missing modeline alone, and preserves a modeline
pointing elsewhere. Tracking a repository creates only its current modeline.
See [Operations and recovery](operations-and-recovery.md#config-documents-and-conflicts)
for hashes, backups and conflicts.

### Editing in the web UI

The Settings tabs of the web UI edit the same two kinds of file, at `/settings`
(`config.yaml`) and `/repos/<owner>/<repo>/settings` (that repository's file).
Both tabs share one draft, so switching tabs keeps unsaved edits.

The Form tab has one group per top-level key, titled with that key. Each field
shows when it applies, using the scope table above. Edits change only the key
they touch, so comments elsewhere in the file survive a save.

- `roles.default` and `roles.reviewer` are shared assignments. Each lists the
  roles that inherit it. Every role row shows the assignment it runs on until
  you override it, and where that comes from.
- `harnesses.opencode.experimental` is shown only for harnesses that are not
  verified against a live model yet, with a warning. A role on such a harness
  is an error until the toggle is on. The error links to the toggle.
- On a repository, `concurrency` shows the effective cap when it is above the
  global `maxIssuesInFlight`, because the global value caps every repository.
- If the YAML does not parse, the Form tab says so and asks you to fix it in
  the Raw tab.

The Raw tab is a YAML editor with completion and hints from the generated
schemas. Drafts are validated shortly after you stop typing, and problems
appear inline and in a list below the editor.

"Review and save" shows a line diff and, for each changed key, when it applies
(see the scope table above). The save is guarded by the version the editor
loaded. If the file changed on disk since then, the editor reports a conflict
and offers to reload, which replaces unsaved edits. Changing `workspace` shows
a warning first, because Ralphie deletes run directories under it.

### Validation

Each file is validated against its own strict schema, and an error names the
file's path. Unknown keys, wrong types, and unknown values fail with the
offending key path, for example
`limits.reviewRounds: Invalid input: expected number, received string`. A key
that is valid only in the other kind of file says where it belongs. The merged
result of the layers below is validated again; errors caused by a `--set`
override are marked `(from --set)`.

An invalid `config.yaml` fails startup for every repository. An invalid
repository file fails only that repository.

## Choosing a repository

Ralphie is invoked as `ralphie drain [owner/]repo`. Nothing is inferred from the
current directory.

| Argument | Resolved to |
| --- | --- |
| `owner/repo` or a GitHub HTTPS/SSH clone URL | Used as given. |
| `repo` | `<login>/repo`, where the login is the one `gh` is authenticated as (`gh api user`, honoring `GH_TOKEN`/`GITHUB_TOKEN`). |

The resolved repository must be tracked (see
[Tracked repositories](#tracked-repositories)).

## Layering

For the selected repository, settings are layered from lowest to highest
precedence:

1. Built-in defaults.
2. `config.yaml`.
3. The repository's file, `repos/<owner>/<repo>.yaml`.
4. `--set path=value` overrides, in command-line order.

Mappings merge key by key. Lists and scalars replace the lower layer
entirely: a repository file that sets `intake.requireLabels` does not add to
the list in `config.yaml`.

Relative paths (`skills.dir`, `workspace`) and `~` resolve against the
directory of the file that sets them, so `skills.dir: ./skills` in
`config.yaml` means `<config dir>/skills`. A path set with `--set` resolves
against the current directory.

### `--set path=value`

`--set` is repeatable. The path is dotted; a key containing dots or a slash
is double-quoted, and the value is read as YAML:

```bash
ralphie drain acme/api \
  --set limits.reviewRounds=3 \
  --set 'intake.requireLabels=[bug, backend]' \
  --set branch=develop
```

An override may set any key of the merged settings. Quote the whole argument
for your shell when the value contains spaces or brackets.

## Keys

`config.yaml`:

```yaml
workspace: ~/.ralphie
maxIssuesInFlight: 4
approval: safe
harnesses:
  claude:
    model: opus
    effort: high
    approval: safe
roles:
  default: claude
  reviewer:
    harness: claude
    model: sonnet
intake:
  requireLabels: [bug]
  sort: created:asc
triage:
  enabled: false
labels:
  needs-triage: needs-triage
  needs-info: needs-info
  ready-for-agent: ready-for-agent
  ready-for-human: ready-for-human
  wontfix: wontfix
skills:
  dir: ./my-skills
limits:
  implementationAttempts: 3
  reviewRounds: 5
  verificationFixes: 5
  sessionTimeoutMinutes:
    edit: 60
    readOnly: 15
  maxBudgetUsd: 5
history:
  autoCleanup: true
  keep: 20
```

`repos/acme/api.yaml` (any overridable key may also appear here):

```yaml
branch: develop
verify:
  - bun run check
merge: auto
concurrency: 1
intake:
  requireLabels: [bug, backend]
```

Every key is optional. The examples show the shape of each key, not its
default; the tables below list the defaults.

### Key placement

| Key | Where | Default |
| --- | --- | --- |
| `workspace`, `maxIssuesInFlight` | `config.yaml` only | see below |
| `branch`, `verify`, `merge`, `concurrency` | repository file only | see below |
| `approval`, `harnesses`, `roles`, `intake`, `triage`, `labels`, `skills`, `limits`, `history` | either; the repository file overrides `config.yaml` | see below |

`maxIssuesInFlight` and `concurrency` are live: each run reads them at every
scheduling decision, so an edit applies to the next start without a restart.

### When a change applies

Settings are read again each time an issue starts ([ADR-0010](adr/0010-settings-are-fixed-per-issue.md)):

- Run-scoped keys (`workspace`, `branch`, `intake`, `triage`, `labels`) are
  fixed when the run starts. A change applies from the next run.
- Issue-scoped keys (`approval`, `harnesses`, `roles`, `limits`, `skills`,
  `verify`, `merge`) are fixed when each issue starts, for all of its attempts
  and review rounds. A healthy issue in flight never picks up a change.
- A frozen issue (see [Stalls](operations-and-recovery.md#stalls)) takes the
  current values when it resumes. If its harness or model changed, its step
  restarts with a fresh session without using an attempt.
- `--set` overrides apply again on every re-read.
- Settings that do not resolve, or name a harness the startup checks reject,
  stall the run with a `config` fault: an invalid `config.yaml` stalls every
  active run, an invalid repository file only that repository's run. Nothing new
  starts until a change makes the settings valid again. Startup checks run only
  for the harness assignments a run has not checked yet; a cached failure keeps
  the stall without another check.

### Global settings

| Key | Default | Description |
| --- | --- | --- |
| `approval` | `safe` | Approval mode of the editing roles (`implementer`, `fixer`): `safe` or `yolo`. Overridable per repository and per harness. See [Approval modes](safety.md#approval-modes). |
| `workspace` | `~/.ralphie` | Root directory for per-run workspaces (`<workspace>/<run-id>/`), each holding one clone and issue worktrees. Run state and artifacts live in run history instead (see [Operations and recovery](operations-and-recovery.md#state-and-artifacts)). Ralphie deletes each run's subdirectory; use a path dedicated to Ralphie (see [Workspace risk](safety.md#workspace-risk)). `config.yaml` only. |
| `maxIssuesInFlight` | `4` | Positive integer. Cap on issues in flight across every run in the process, through one slot pool shared by all runs. Read at each scheduling decision; lowering it stops new starts only. `config.yaml` only. See [Queue behavior](workflows.md#queue-behavior). |
| `history.autoCleanup` | `true` | Whether a repository's oldest finished runs are deleted when a run finishes. Overridable per repository. |
| `history.keep` | `20` | Positive integer. Finished runs kept per repository; active and interrupted runs are never counted. Read when a run finishes. Overridable per repository. |

### `harnesses` and `roles`

Every agent session runs as a role on a harness. The harnesses are `claude`
(Claude Code), `codex`, `pi`, and `opencode`. Sessions run through the
harness's own command-line program, which brings its own login and
credentials; Ralphie stores none.

`harnesses.<name>` sets the defaults for sessions on that harness:

| Key | Default | Description |
| --- | --- | --- |
| `harnesses.<name>.model` | harness default | Model passed to the harness. |
| `harnesses.<name>.effort` | harness default | Reasoning effort passed to the harness. |
| `harnesses.<name>.approval` | top-level `approval` | Approval mode for editing roles that run on this harness. |
| `harnesses.<name>.experimental` | `false` | Opt in to a harness whose adapter has not been verified against a live model. Currently only `opencode` needs it: startup refuses any role assigned to OpenCode until `harnesses.opencode.experimental: true` is set. Other harnesses ignore it. |

`roles` assigns a harness to each role. A value is a harness name, or a
mapping `{ harness, model, effort }` whose `model` and `effort` override the
harness defaults for that role.

| Key | Default | Description |
| --- | --- | --- |
| `roles.default` | `claude` | Harness for every role without its own assignment. |
| `roles.reviewer` | `roles.default` | Assignment both `standards-reviewer` and `spec-reviewer` inherit. |
| `roles.triager`, `hand-off-verifier`, `implementer`, `resolution-verifier` | `roles.default` | Per-role assignment. |
| `roles.standards-reviewer`, `roles.spec-reviewer` | `roles.reviewer`, else `roles.default` | Per-role assignment. |
| `roles.fixer` | the resolved `implementer` | Per-role assignment. |

The sessions map onto the roles as follows: AFK triage is the `triager`; the
hand-off confirmation uses the read-only `hand-off-verifier` role;
implementation is the `implementer` (it also writes the commit message);
repair sessions are the `fixer`; the review gate runs the `standards-reviewer`
and the `spec-reviewer`; issue-resolution checks are the `resolution-verifier`.

`roles.preflight` is a removed key. Replace it with `roles.hand-off-verifier`;
configuration loading rejects the old key with that replacement in the error.
`roles.decomposer` and `limits.maxDecompositionDepth` are removed keys without
replacements; configuration loading rejects each with an error naming the key.

Startup checks each assigned harness (the `triager` only when
`triage.enabled` is true) by running its `--version`. A harness older than the
minimum below stops the run with an error naming the harness and the version it
needs. Output that contains no readable version only produces a warning.

| Harness | Minimum version |
| --- | --- |
| Claude Code (`claude`) | 2.1.289 |
| Codex (`codex`) | 0.160.0 |
| OpenCode (`opencode`) | 2.0.22 |
| pi (`pi`) | 1.0.2 |

Only the editing roles (`implementer`, `fixer`) may edit the checkout; the
others run read-only. How the editing roles are approved is described under
[Approval modes](safety.md#approval-modes), and each session's time limit is
under `limits.sessionTimeoutMinutes`. `pi` and `opencode` editing roles need
`approval: yolo`.

### `intake`

| Key | Default | Description |
| --- | --- | --- |
| `intake.requireLabels` | `[]` | An issue must carry every listed label to enter the queue (AND filter). Added to the mandatory `labels.ready-for-agent` label. |
| `intake.sort` | `created:asc` | Queue order: `created`, `updated`, or `comments`, optionally suffixed `:asc` or `:desc`. Without a suffix the order is ascending. |

### `triage`

| Key | Default | Description |
| --- | --- | --- |
| `triage.enabled` | `false` | Run AFK triage before the queue. See [AFK triage](workflows.md#afk-triage). |

### `labels`

Maps Matt Pocock's five canonical triage roles to the label names used in the
tracker. Each value is a non-empty label name and defaults to the role's own
name. Two roles may not share one label (compared case-insensitively).

| Key | Default |
| --- | --- |
| `labels.needs-triage` | `needs-triage` |
| `labels.needs-info` | `needs-info` |
| `labels.ready-for-agent` | `ready-for-agent` |
| `labels.ready-for-human` | `ready-for-human` |
| `labels.wontfix` | `wontfix` |

### `skills`

| Key | Default | Description |
| --- | --- | --- |
| `skills.dir` | the skills bundled with Ralphie | Directory whose subdirectories are skills (each holds a `SKILL.md`). Relative paths resolve against the directory of the file that sets them. |

Before each session Ralphie copies these skills into the harness's project
skills directory (`.claude/skills`, `.agents/skills` for Codex, `.pi/skills`,
`.opencode/skills`). A repository skill with the same name is set aside for the
session and restored afterwards, so Ralphie's copy wins while other repository
skills stay available. Everything injected is added to the checkout's
`.git/info/exclude`, and is removed again when the session ends. Sessions that
overlap in one working directory (the parallel reviewers) share one injection:
the first prepares the checkout, and the last to finish restores it. If the
repository has no `docs/agents/issue-tracker.md` or
`docs/agents/triage-labels.md`, Ralphie generates them for the session: the
label table comes from `labels`, and the tracker doc says issue content is in
the prompt, permits `gh` reads, and instructs sessions not to mutate the
tracker. Committed versions always win.

### `limits`

All limits are positive; counts are integers.

| Key | Default | Description |
| --- | --- | --- |
| `limits.implementationAttempts` | `3` | Implementation attempts allowed when sessions leave an unresolved empty diff or an implementer session times out. After the last attempt the issue is handed off `ready-for-human`. |
| `limits.reviewRounds` | `5` | Review rounds before an `implementation_exhausted` hand-off. At most `20`. |
| `limits.verificationFixes` | `5` | Repair attempts allowed after a failing pre-commit hook or `verify` command. |
| `limits.sessionTimeoutMinutes.edit` | `60` | Wall-clock limit of one session in an editing role. Exceeding it kills the session's process group and counts as a failed attempt. |
| `limits.sessionTimeoutMinutes.readOnly` | `15` | The same limit for read-only roles. |
| `limits.maxBudgetUsd` | none | Spend cap in US dollars for each session. Only Claude Code enforces it; Codex, pi and OpenCode ignore it, and startup warns for every assigned harness that cannot. |

### Repository files

Each `repos/<owner>/<repo>.yaml` accepts the overridable keys (`approval`,
`harnesses`, `roles`, `intake`, `triage`, `labels`, `skills`, `limits`,
`history`), overriding `config.yaml` for that repository only, plus four keys
that exist only here:

| Key | Default | Description |
| --- | --- | --- |
| `branch` | `main`, otherwise `master` | Base branch the issue's `ralphie/issue-<n>` delivery branch and its draft pull request are created against. Work is never pushed to it directly. |
| `verify` | `[]` | Deterministic gate commands run in order after changes are staged (after the checkout's pre-commit hook, if any), each under a 30-minute deadline. With no commands and no hook, the gate is skipped and review proceeds on the staged diff alone. |
| `merge` | `auto` | `auto` merges an approved pull request after required checks pass and then closes the issue; `human` leaves every merge, and every closure, to a person. |
| `concurrency` | `1` | Positive integer. Issues one run has in flight at once, triage included, capped further by `maxIssuesInFlight`. Read at each scheduling decision. See [Queue behavior](workflows.md#queue-behavior). |

## Removed flags

Each former flag now fails with an error naming its replacement.

| Former flag | Config key |
| --- | --- |
| `-b`, `--branch` | `branch` (repository file) |
| `--verify-command` | `verify` (repository file) |
| `--issue-label` | `intake.requireLabels` |
| `--issue-sort` | `intake.sort` |
| `--implementation-attempts` | `limits.implementationAttempts` |
| `--max-decomposition-depth` | none: decomposition was removed |
| `--workspace` | `workspace` |
| `--model` | `harnesses.<harness>.model` or `roles.<role>.model` |
| `--thinking` | `harnesses.<harness>.effort` or `roles.<role>.effort` |
| `--notify-needs-attention` | none: hand-offs are always on |
| `--needs-attention-label` | `labels.ready-for-human` |

## Removed keys

Configuration loading rejects each removed key with an error naming it.

| Removed key | Replacement |
| --- | --- |
| `repos` | One `repos/<owner>/<repo>.yaml` file per repository. |
| `defaultOwner` | Name the repository as `owner/repo`; a bare name uses the `gh` login. |
| `roles.preflight` | `roles.hand-off-verifier` |
| `roles.decomposer` | none |
| `limits.maxDecompositionDepth` | none |
