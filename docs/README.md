# Ralphie documentation

This directory is the detailed documentation set for Ralphie. The [root
README](../README.md) is the concise product overview and a pointer into this
set; these pages are the authoritative home for contracts that should not be
buried in a landing page.

## Suggested reading paths

### New user

1. [Getting started](getting-started.md): prerequisites, installation,
   authentication, verification, and a safe first run in the browser or with
   `drain`.
2. [Safety](safety.md): understand what a mutation-enabled run can change.
3. [Workflows](workflows.md): see how issues are routed and delivered.
4. [Configuration](configuration.md): write the config file.
5. [CLI reference](cli-reference.md): choose options and adapt the recipes.

### Operator

1. [Safety](safety.md): review delivery guardrails, the local server's mutation
   boundaries, and workspace risks before operating on a real repository.
2. [Configuration](configuration.md) and [CLI reference](cli-reference.md) -
   settings, invocation, output, and environment variables.
3. [Operations and recovery](operations-and-recovery.md): interpret output,
   inspect artifacts, and understand what remains after interruption.
4. [Workflows](workflows.md): understand implementation and
   pull-request delivery.

### Contributor

1. [Development](development.md): local setup, checks, tests, and contribution
   expectations.
2. [Architecture](architecture.md): runtime assembly and domain boundaries.
3. [Workflows](workflows.md): behavior and mutation boundaries to preserve.
4. [Operations and recovery](operations-and-recovery.md): state and recovery
   contracts that changes must not break.

### Release maintainer

1. [Getting started](getting-started.md): the installation contract
   (`bunx @beremaran/ralphie`) and first run.
2. [Development](development.md): build, package smoke, and the tag-triggered
   npm publish flow.
3. [Operations and recovery](operations-and-recovery.md): operational state and
   cleanup behavior.

## Page map

| Page | Purpose |
| --- | --- |
| [Getting started](getting-started.md) | Install Ralphie, configure credentials, verify it, and make the first run in the browser or with `drain`. |
| [Workflows](workflows.md) | Explain issue routing, implementation, pull-request delivery, and run controls. |
| [Safety](safety.md) | Define deterministic Git/GitHub safety checks, the local server's mutation boundaries and threat model, and destructive workspace behavior. |
| [Configuration](configuration.md) | Define the YAML config directory, every key and default, repository files, and `--set`. |
| [CLI reference](cli-reference.md) | Record the command syntax (`drain`, `run`, `init`, `models`), remaining options, environment variables, and recipes. |
| [Operations and recovery](operations-and-recovery.md) | Document progress, artifacts, state, cancellation, failure, and cleanup. |
| [Architecture](architecture.md) | Map runtime, orchestrator, domain services, the local server and browser app, and source locations. |
| [Development](development.md) | Explain local development, the browser build, test commands, optional registry checks, the vendored skills sync, and contribution rules. |

## Research notes

Point-in-time design research captured while building the web UI and the
configuration editor. These notes are historical context, not contracts; the
pages above own current behaviour.

- [AI web UI frameworks for Ralphie: survey](research/ai-web-ui-frameworks.md)
- [Harness partial-output streaming in headless mode](research/harness-partial-streaming.md)
- [Ralphie configuration editor: best practices and design](research/ralphie-config-editor.md)
- [Ralphie web UI: library fit](research/ralphie-web-ui.md)
- [Ralphie web UI: app shell and non-AI components](research/ralphie-web-ui-shell.md)
- [yaml package, parser agreement, Monaco bundling](research/yaml-and-monaco.md)

## Keeping documentation current

Keep each contract authoritative on one page. Put new settings in
[Configuration](configuration.md), new CLI options in the [CLI
reference](cli-reference.md), workflow behavior in [Workflows](workflows.md),
recovery behavior in [Operations and recovery](operations-and-recovery.md),
component changes in [Architecture](architecture.md), and release changes in
[Development](development.md)'s publishing section. Summaries elsewhere should
link here rather than copy sections that can drift. Keep safety warnings
visible before mutation-enabled commands and use relative links so pages work
on GitHub and in a checkout.
