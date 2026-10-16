# Getting started

This page is for a new operator setting up Ralphie and performing the first
safe validation. It is the authoritative guide to prerequisites, installation,
credential setup, verification, the first run in the browser UI, and headless
runs for scripts and CI. Return to the [documentation index](README.md) for
other task paths.

> [!CAUTION]
> Ralphie pushes verified candidates to `ralphie/issue-<n>` delivery branches,
> opens draft pull requests, and, with `merge: auto`, may merge them and close
> issues. Validate against a repository you control and read the
> [safety model](safety.md) before enabling mutations.

## Prerequisites and authentication

Ralphie is distributed as a single npm package. Running it needs:

- [Bun](https://bun.sh/) (also needed to build from source);
- [Git](https://git-scm.com/) and the
  [GitHub CLI](https://cli.github.com/) (`gh`);
- a POSIX shell;
- at least one supported coding-agent command-line program, signed in: Claude
  Code (`claude`, the default), Codex (`codex`), pi (`pi`), or OpenCode
  (`opencode`).

Agent sessions run through that program, headless, in the repository
checkout. It brings its own login, so Ralphie asks for no model credentials
and stores none. Pick the harness, model and effort per role with the
`harnesses` and `roles` keys in the
[configuration file](configuration.md#harnesses-and-roles); without them every
role uses Claude Code with its own defaults. Sessions inherit Ralphie's GitHub
and git authority; see the [safety model](safety.md#session-authority).

For interactive GitHub authentication, run `gh auth login` and verify the
selected account with `gh auth status`. For unattended runs, supply a token
through the environment as described under
[Environment variables](cli-reference.md#environment-variables).

Ralphie only works on open issues labelled `ready-for-agent` (the label name
is configurable). Label at least one issue before the first run, or enable
[AFK triage](workflows.md#afk-triage).

Permission needs depend on the run. The issue workflow needs read access to the
target repository and its issues; permission to push the `ralphie/issue-<n>`
delivery branches; permission to create, review, and merge pull requests (with
`merge: auto`); and permission to comment on, label, and close issues.

## Installation

### Published package

Use Bun's package runner to run the latest published version without a global
installation:

```bash
bunx @beremaran/ralphie --version
```

For a global install, `bun add -g @beremaran/ralphie` provides the `ralphie`
command. The `@beremaran` scope is intentional. Do not substitute the unrelated
unscoped npm package named `ralphie`; use `@beremaran/ralphie` for this CLI.

### Source checkout

For development or to run the current checkout:

```bash
git clone https://github.com/beremaran/ralphie.git
cd ralphie
bun install --frozen-lockfile
bun run index.ts --version
```

## Verify the installation

For the published package (Bun required):

```bash
bunx @beremaran/ralphie --version
git --version
gh --version
gh auth status
```

For a source checkout, use the source entry point instead (Bun required):

```bash
bun run index.ts --version
```

The output forms are described under
[Version and help](cli-reference.md#version-and-help).

## Create the config file

Run `ralphie init` once. It looks for the supported harnesses (`claude`,
`codex`, `pi`, `opencode`) on PATH and writes a commented `config.yaml` and an
empty `repos/` directory in the config directory (the default location, or
`--config <dir>`), assigning the first harness it finds to every role. The
defaults pass the startup checks for the harnesses it found. It refuses to
overwrite an existing `config.yaml` and fails when no harness is installed.
Running Ralphie without a config file points you back to `init`.

## First run in the browser

Start the local server:

```bash
bunx @beremaran/ralphie run
```

It binds `127.0.0.1:7337` by default, prints its launch URL once, and stays
running until Ctrl-C or SIGTERM. Open that exact URL to authenticate the
browser (`--open` opens it for you). Restarting the server invalidates existing
cookies, and a non-loopback bind warns, because anyone with the launch URL can
use every server control. See
[Local server](cli-reference.md#local-server) for the flags and
[Safety](safety.md#local-browser-server) for the threat model.

### Add a repository

Ralphie works only on tracked repositories. In the browser UI, choose **+ Add
repository** in the left rail and enter `owner/repo`. Tracking resolves the
repository's casing from GitHub, creates `repos/<owner>/<repo>.yaml` in the
config directory (an empty file is enough), and opens its Settings tab; you can
also create that file by hand. Untracking from the repository header deletes
the file and leaves run history and GitHub untouched.

### Start a run

Open the repository's Run tab. It previews the queue it would pick up —
eligible issues, and ones blocked by another issue — and **Start** begins the
run. The tab then shows the run's status, its issue tree and its controls:
Pause, Resume, Stop (graceful) and End (hard), with a banner when the run is
stalled, paused, stopping or interrupted. Select an issue to read its
transcript. With `merge: auto` (the default), approved pull requests are merged
after required checks and the issue closes; with `merge: human`, approved work
waits for a person to merge. See [Workflows](workflows.md) for the full
delivery flow and
[Operations and recovery](operations-and-recovery.md) for what the run records
and leaves behind.

## Headless runs for scripts and CI

`drain` runs one repository's queue without the browser and exits when it is
done:

```bash
bunx @beremaran/ralphie drain owner/repository
```

Like the server, it holds the shared
[run-history lock](operations-and-recovery.md#run-history-lock), so one drain
or server runs at a time. A plain `drain` fails, exit `1`, while a run for that
repository is interrupted; `--resume` continues that run from its saved state,
and Ctrl-C or SIGTERM interrupts a run and exits `130`. Success is `0`, and
hand-offs count as success. An environmental fault — a limit, outage or
expired login — stalls the run instead of exiting it; see
[Stalls](operations-and-recovery.md#stalls). `drain` accepts `--config`,
`--set`, and `--output json`, which writes the event-log records to stdout as
JSON Lines. From a source checkout, replace the package runner with
`bun run index.ts`.

## Target-repository verification dependencies

Deterministic verification is opt-in. List one or more
commands under `verify` in the repository's file `repos/<owner>/<repo>.yaml` in the
[configuration directory](configuration.md) to run the target's checks in the checkout through
`/bin/sh` after changes are staged; when omitted, the gate is skipped and
review proceeds on the staged diff alone. The tools used by a supplied command
belong to the target repository's contract, not Ralphie's runtime: a command
that uses Bun, Node.js, or a project compiler needs those tools present in the
environment you run Ralphie in.

For all available options, continue to the [CLI reference](cli-reference.md).
