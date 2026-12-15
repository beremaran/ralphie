# Ralphie

**Turn a GitHub issue queue into reviewed pull requests with a coding-agent harness.**

[![CI](https://github.com/beremaran/ralphie/actions/workflows/ci.yml/badge.svg)](https://github.com/beremaran/ralphie/actions/workflows/ci.yml)

Ralphie is an opinionated CLI that reads open GitHub issues, asks
a headless coding-agent harness (Claude Code first) for schema-validated
decisions, and implements each agent-ready issue. Agents handle reasoning and
code changes; Ralphie keeps Git, GitHub, run state, diagnostics, and safety
checks deterministic.

Ralphie runs as a local web server with a browser UI, or headlessly through
`ralphie drain` for scripts and CI. Install the latest release with
`bun add -g @beremaran/ralphie`, or try it with `bunx @beremaran/ralphie
--version`. The [getting-started guide](./docs/getting-started.md) walks
`ralphie init`, tracking a repository, the first server run, and the headless
path; read the [safety model](./docs/safety.md) before enabling mutations.

## Features

- **Schema-validated agent decisions.** Triage and implementation come from a
  headless coding-agent harness — Claude Code, Codex, pi, or OpenCode — and
  are validated against schemas, not prose.
- **Deterministic delivery.** Git, GitHub, run state, and safety checks stay
  in deterministic code: `ralphie/issue-<n>` delivery branches, draft pull
  requests, review sessions, and a configurable merge policy.
- **Humans stay in the loop where it matters.** Anything needing a person
  becomes a hand-off (`needs-info` or `ready-for-human`); the
  [safety model](./docs/safety.md) defines the mutation boundaries.
- **Two surfaces, one runtime.** A local browser UI for watching and
  controlling runs, and `ralphie drain` for headless use in scripts and CI.
- **Recoverable by design.** Run history, diagnostics, and problem reports
  live outside the workspace, and interrupted runs resume from saved state.

## Usage

```bash
ralphie init                      # write a commented config.yaml, assign harnesses
ralphie run                       # browser UI and run controls (127.0.0.1:7337)
ralphie drain owner/repository    # headless queue drain for scripts and CI
```

Ralphie works on open issues labelled `ready-for-agent`. It needs Bun, Git,
the GitHub CLI, and at least one signed-in harness; the
[getting-started guide](./docs/getting-started.md) covers prerequisites,
authentication, and the first safe run.

## Configuration

Settings live in a YAML config directory that `ralphie init` creates; the
`harnesses` and `roles` keys assign a harness, model, and effort per role.
Ralphie asks for no model credentials and stores none — each harness CLI
keeps its own login. Every key is documented in
[Configuration](./docs/configuration.md).

## Documentation

Start with the [documentation index](./docs/README.md). Audience entry points:

- New user: [Getting started](./docs/getting-started.md), then
  [Safety](./docs/safety.md).
- Operator: [Workflows](./docs/workflows.md),
  [CLI reference](./docs/cli-reference.md), and
  [Operations and recovery](./docs/operations-and-recovery.md).
- Contributor: [Development](./docs/development.md) and
  [Architecture](./docs/architecture.md).
- Release maintainer: [Publishing](./docs/development.md#publishing).

## License

Ralphie is [MIT licensed](./LICENSE).
