# CLI reference

This page is for operators automating Ralphie. It is the authoritative
reference for invocation syntax, command-line options, environment variables,
and common recipes. Settings live in the [configuration file](configuration.md). Return to the
[documentation index](README.md) for suggested reading paths.

## Invocation

```text
bunx @beremaran/ralphie [owner/]repository [options]
```

`[owner/]repository` is required. It accepts an `owner/name` slug, a GitHub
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
> Ralphie commits and pushes directly to the selected branch. Test against a
> repository you control, and read the [safety model](safety.md) before
> running it.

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
| `--set <path=value>` | none | Override one configuration key for this run; repeatable. The path is dotted, a key containing a dot or slash is double-quoted, and the value is YAML. Applied after `config.yaml` and the repository's file. Relative paths resolve against the current directory. |
| `--output <mode>` | `default` | Output mode: `default` renders the full-screen TUI on a terminal and plain append-only lines when piped or in CI; `json` writes JSON Lines on stdout. |

The short aliases are `-h` for `--help` and `-v` for `--version`. Former flags
fail with an error naming the configuration key that replaces them; the
mapping is in [Configuration](configuration.md#removed-flags).

Every run processes the entire matching open-issue queue, sequentially, in the
order set by `intake.sort`.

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
bunx @beremaran/ralphie owner/repository
```

Use a different config directory and a bare repository name:

```bash
bunx @beremaran/ralphie repository --config ./ralphie-config
```

Override settings for one run:

```bash
bunx @beremaran/ralphie owner/repository \
  --set 'intake.requireLabels=[bug]' \
  --set limits.reviewRounds=3
```

Choose a model and effort for one run with `--set` (see
[Configuration](configuration.md#harnesses-and-roles)):

```bash
bunx @beremaran/ralphie owner/repository \
  --set harnesses.claude.model=opus \
  --set harnesses.claude.effort=high
```

Write machine-readable progress to stdout:

```bash
bunx @beremaran/ralphie owner/repository --output json > ralphie.jsonl
```

The workflow commits and pushes directly to the selected branch. It is not a
wait-for-human-review mode: approved work is committed, the remote head is
revalidated, and the commit is pushed without force before the source issue is
closed. Read [Workflows](workflows.md) and [Safety](safety.md) before running
it; the workspace is deleted, so read [Workspace risk](safety.md#workspace-risk)
first.

## Version and help

`ralphie --version` prints only the release version. For automation,
`ralphie --version --output json` prints a stable object containing `version`
and `commitSha`. Both forms work without a repository, GitHub credentials, or
a model provider. Release builds embed the immutable commit SHA supplied by
the build entry point; local builds use the documented `local` commit sentinel
when no release SHA is supplied.
