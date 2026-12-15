# Contributing

Thanks for your interest in improving Ralphie.

## Before you start

- Read the [safety model](docs/safety.md). Ralphie mutates real
  repositories: it pushes delivery branches, opens pull requests, and can
  merge them. The docs explain every boundary before you point it at a
  repository you control.
- Search [existing issues](https://github.com/beremaran/ralphie/issues)
  first, and open new ones with the bug or feature template.

## Development

```bash
bun install --frozen-lockfile
bun run index.ts --version    # smoke: the source entry point works
```

The full gate is `bun run check` — format, lint, typecheck, source audit,
tests, and build. CI runs the same steps, so run it before opening a pull
request. [Development](docs/development.md) covers the UI watch loop,
tests, and the vendored-skills sync;
[Architecture](docs/architecture.md) maps the runtime and domain
boundaries.

## Conventions

- `vendor/mattpocock-skills/` is pinned and never hand-edited; adjust
  Ralphie's prompt overlays instead (ADR-0002).
- Each contract lives on one documentation page; see the
  [documentation index](docs/README.md) for where new facts belong.
- Architectural decisions get an ADR in `docs/adr/`.
- Commit subjects follow the Conventional Commits style
  (`fix(git): …`, `docs: …`); keep each commit focused.
- Update `CHANGELOG.md` when behaviour, output, or the recovery contract
  changes.
