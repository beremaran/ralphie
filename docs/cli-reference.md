# CLI reference

This page is for operators automating Ralphie. It is the authoritative
reference for invocation syntax, command-line options, environment variables,
and common recipes. Settings live in the [configuration file](configuration.md). Return to the
[documentation index](README.md) for suggested reading paths.

## Invocation

```text
bunx @beremaran/ralphie drain [owner/]repository [--resume] [options]
bunx @beremaran/ralphie run [--open] [--port <n>] [--host <addr>] [--config <dir>]
bunx @beremaran/ralphie init [--config <dir>]
bunx @beremaran/ralphie models [--output json]
```

Bare `ralphie` prints the help. A repository passed without a command fails
with a pointer to `ralphie drain owner/repo`. `drain` works through the
repository's queue headlessly and exits; it takes the [run-history
lock](operations-and-recovery.md#run-history-lock), so a second drain (or a
running server) fails instead of running alongside it.

An interrupted run blocks `drain` until it is resumed: `drain` fails, exit `1`,
and names the run. Add `--resume` to continue that run from its saved state
(see [Interruption and recovery](operations-and-recovery.md#interruption-and-recovery)).
Without an interrupted run, `--resume` fails.

`[owner/]repository` is required by `drain`. It accepts an `owner/name` slug, a GitHub
HTTPS/SSH clone URL, or a bare repository name whose owner is the
authenticated `gh` login (see
[Configuration](configuration.md#choosing-a-repository)). The repository must
be tracked by a `repos/<owner>/<repo>.yaml` file. Nothing is inferred
from the current directory. Extra positional arguments are rejected. When
running from a source checkout, replace the package runner with
`bun run index.ts`.

Run `bunx @beremaran/ralphie --help` for the help generated from the current
command schema.

> [!CAUTION]
> Ralphie pushes verified candidates to `ralphie/issue-<n>` delivery branches
> and opens draft pull requests. Test against a repository you control, and
> read the [safety model](safety.md) before running it.

## `init`

```text
bunx @beremaran/ralphie init [--config <dir>]
```

Detects the harnesses on PATH and writes a commented starter `config.yaml` and an
empty `repos/` directory in `--config` or the default config directory, and
prints how to track a repository. It never overwrites an existing
`config.yaml` and
fails when no supported harness is found. See
[Getting started](getting-started.md#create-the-config-file).

## `models`

```text
bunx @beremaran/ralphie@latest models
bunx @beremaran/ralphie@latest models --output json
```

Lists the models reported by every supported harness on PATH: Claude Code,
Codex, pi, and OpenCode. No repository, Ralphie config, or GitHub login is
required. `--config`, `--set`, and extra positional arguments are rejected.
Discovery uses each harness's own credentials and configuration and may
contact its provider for metadata. It never submits a prompt or starts a
model turn. A reported model is a catalog entry, not a guarantee that your
account can run it.

The default output groups model IDs by harness, with display names where
provided. Use an ID as `harnesses.<harness>.model` or `roles.<role>.model` in
your config; pi and OpenCode IDs include the provider prefix.

`--output json` writes one JSON document (not JSON Lines):

```json
{"harnesses":[{"harness":"claude","status":"available","models":[{"id":"opus","name":"Opus"}]},{"harness":"codex","status":"unavailable","models":[],"message":"..."},{"harness":"pi","status":"error","models":[],"message":"..."},{"harness":"opencode","status":"available","models":[]}]}
```

Every harness has `harness`, `status`, and `models`; models have `id` and an
optional `name`. Unavailable harnesses (including unsupported installed
versions) and discovery errors include a `message`. Discovery failures do
not suppress another harness's results. The command succeeds if at least
one harness lists models successfully, including an empty catalog, and
fails with exit code `1` if none can. Each installation check and model
listing has a 15-second deadline. Ctrl+C cancels discovery.

## Options

All behavior settings live in the [configuration file](configuration.md).
These options remain on the command line:

| Option | Default | Description |
| --- | --- | --- |
| `--config <dir>` | `$XDG_CONFIG_HOME/ralphie`, else `~/.config/ralphie` | Directory holding `config.yaml` and `repos/`. A missing `config.yaml` is an error. |
| `--set <path=value>` | none | Override one setting of the repository's effective settings for this run; repeatable, never written to a file. The path is dotted with no `repos."owner/repo".` prefix, a key containing a dot or slash is double-quoted, and the value is YAML. It reaches global-only, overridable and repository-only keys; a removed key fails as it would in a file. Applied after `config.yaml` and the repository's file. Relative paths resolve against the current directory. |
| `--output <mode>` | `default` | Output mode: `default` writes only the lifecycle lines to stderr; `json` writes the persisted event-log records as JSON Lines on stdout and nothing to stderr. |
| `--resume` | off | `drain` only. Continue the repository's interrupted run under its own run id, with the issues, worktrees, sessions and settings it saved. Fails when no run is interrupted. |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The queue drained. Hand-offs count as success. |
| `1` | Failure, including an untracked repository, a held run-history lock, or an interrupted run without `--resume`. |
| `130` | Interrupted by Ctrl-C or SIGTERM. The run stays resumable. |

A limit, outage, expired login, unknown model or unreadable checkout does not
exit the run: it stalls until it clears. See
[Stalls](operations-and-recovery.md#stalls).

The short aliases are `-h` for `--help` and `-v` for `--version`. Former flags
fail with an error naming the configuration key that replaces them; the
mapping is in [Configuration](configuration.md#removed-flags).

Every run works through the entire matching open-issue queue in the order set
by `intake.sort`, with up to `concurrency` issues in flight at once (see
[Queue behavior](workflows.md#queue-behavior)).

## Environment variables

Ralphie also reads these environment variables:

| Variable | Purpose |
| --- | --- |
| `GH_TOKEN` | GitHub.com token for noninteractive `gh` authentication (preferred). |
| `GITHUB_TOKEN` | Fallback GitHub.com token alias for `gh`. |

For interactive `github.com` use, authenticate with `gh auth login` and verify
with `gh auth status`. For unattended use, provide `GH_TOKEN` (preferred) or
`GITHUB_TOKEN` as an environment input; it does not need to be printed or
exposed. A mounted GitHub CLI profile is not required when an environment token
is provided. This authentication contract covers `github.com` only. See
[Getting started](getting-started.md) for the first-run setup.

## Common recipes

Run the issue queue with settings from the default config file:

```bash
bunx @beremaran/ralphie drain owner/repository
```

Use a different config directory and a bare repository name:

```bash
bunx @beremaran/ralphie drain repository --config ./ralphie-config
```

Override settings for one run:

```bash
bunx @beremaran/ralphie drain owner/repository \
  --set 'intake.requireLabels=[bug]' \
  --set limits.reviewRounds=3
```

Choose a model and effort for one run with `--set` (see
[Configuration](configuration.md#harnesses-and-roles)):

```bash
bunx @beremaran/ralphie drain owner/repository \
  --set harnesses.claude.model=opus \
  --set harnesses.claude.effort=high
```

Write machine-readable progress to stdout:

```bash
bunx @beremaran/ralphie drain owner/repository --output json > ralphie.jsonl
```

The workflow delivers verified work through `ralphie/issue-<n>` delivery
branches and draft pull requests. Approved pull requests are marked ready for
review; with `merge: auto` Ralphie waits for required checks, merges, and then
closes the issue, while `merge: human` leaves every merge to a person. Read
[Workflows](workflows.md) and [Safety](safety.md) before running it; the
workspace is deleted, so read [Workspace risk](safety.md#workspace-risk)
first.

## Version and help

`ralphie --version` prints only the release version. For automation,
`ralphie --version --output json` prints a stable object containing `version`
and `commitSha`. Both forms work without a repository, GitHub credentials, or
a model provider. Release builds embed the immutable commit SHA supplied by
the build entry point; local builds use the documented `local` commit sentinel
when no release SHA is supplied.

## Local server

`ralphie run [--open] [--port <n>] [--host <addr>] [--config <dir>]` starts the
local browser server and stays running until interrupted. The default address
is `127.0.0.1:7337`; `--port 0` chooses an available port. A busy port fails with
a hint to use `--port`. `--open` opens the printed launch URL in the default
browser. A non-loopback bind prints a warning. `--config` chooses the settings
directory used by server features; `--set` and `--output` are unavailable on
`run`.

The server prints its launch URL once. Open that exact URL to authenticate a
browser; its token is exchanged for a session cookie and removed from the URL.
Restarting the server invalidates existing cookies. The server holds the same
run-history lock as `drain`; a live drain prevents server startup, and a live
server prevents a headless drain. SIGINT or SIGTERM stops the server and removes
the lock.
