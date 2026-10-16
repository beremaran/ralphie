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
