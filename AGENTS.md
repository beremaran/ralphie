# Ralphie

Ralphie is a Bun + TypeScript CLI with a local browser UI (published to npm as `@beremaran/ralphie`) that reads open GitHub issues, asks a headless harness CLI (Claude Code first) for schema-validated decisions, and implements each `ready-for-agent` issue. Anything needing a human becomes a hand-off (`needs-info` or `ready-for-human`). Ralphie's intended division assigns reasoning and edits to sessions and Git, GitHub, run-state, and safety work to deterministic services. Sessions inherit GitHub and git authority, so prompts cannot technically prevent them from committing, pushing, or mutating GitHub.

## Commands

```bash
bun install --frozen-lockfile
bun run check                      # full gate: format:check, lint, typecheck, source:audit, test, build
bun run test                       # bun test tests web/tests (offline; no GitHub/model/npm credentials needed)
bun test tests/options.test.ts     # single file
bun test tests/git -t "<name>"     # filter by directory and test name
bun run typecheck                  # tsc --noEmit (server, web, web tests)
bun run lint                       # Biome; the only rule is cognitive complexity <= 12
bun run format                     # Biome, 4-space indent, double quotes, semicolons
bun run source:audit               # offline reachability audit from index.ts / scripts/build.ts
bun run build                      # bundles dist/ralphie.js and the web/ app into dist/ui
bun run dev:web                    # rebuild dist/ui as web/ changes; serve it with `ralphie run`
bun run package:check              # pack, install and smoke-check the tarball
bun run start -- run               # start the local server from source
bun run start -- drain owner/repo  # drain a queue from source (needs a config file; `ralphie init` writes one)
bun run skills:sync [ref]          # refresh vendor/mattpocock-skills from upstream (network)
bun run smoke:live -- --scratch-repo owner/repo   # opt-in live run against a scratch repo; never part of check
```

CI runs the same steps plus `bun run package:check`, the packed-tarball check.

Never point the mutating CLI at a repository you don't control. It pushes `ralphie/issue-<n>` delivery branches, opens pull requests and merges them under the configured `merge` policy, and recursively deletes the run's `<workspace>/<run-id>/` directory before preparing it and again after a successful run.

## Architecture

Flow: `index.ts` → `src/cli.ts` / `src/command.ts` / `src/options.ts` (inbound adapter, terminal decision, top-level error boundary) → `src/runtime.ts` (composition root) → `src/workflow/workflow.ts` (orchestration via the `IssueWorkflow` port in `workflow/ports.ts`). `ralphie run` assembles the local server in `src/command.ts`: the `server` context routes requests to the same runtime, `server/app/runs.ts` hosts each run in-process, and `web/` is the browser app served from `dist/ui`.

`src/` is split into bounded contexts (`agent`, `config`, `harness`, `github`, `git`, `issues`, `progress`, `run`, `process`, `server`, `workspace`, `workflow`) plus `shared/`. Each context has a `ports.ts` contract and an `adapters/` folder. The `issues` context also has `domain/` and `app/`; the routing, implementation, verification, artifacts, and recovery logic is in `issues/app/`.

`web/` holds the React browser app with its own DOM-only TypeScript configuration. Browser/server boundary rules live in `tests/architecture.test.ts`; see `docs/architecture.md` when changing shared types or browser I/O, and `docs/development.md` for the UI build and watch loop.

`tests/architecture.test.ts` enforces these rules, so violations fail the suite:

- Contexts may import another context's `ports.ts`, domain modules, and pure `app/` helpers (no I/O, no process/vendor imports), never its `adapters/`. Only `runtime.ts` and `command.ts` instantiate adapters.
- Non-adapter code must not import `node:fs`, `node:child_process`, vendor SDKs, or process streams. File-system ports used by app code (e.g. `IssueArtifactFileSystem`, `RecoveryFileSystem`) are declared in `issues/app/` and implemented in `issues/adapters/`.
- Octokit appears only in the `github` context.
- Application code never reads the clock, generates IDs, or builds workspace paths itself. `Clock`, `IdGenerator`, and `RunLayout` are injected.

Ralphie's intended workflow assigns reasoning and edits to sessions and Git, GitHub, run-state, and safety side effects to deterministic services. Session authority and its limits are described in `docs/safety.md`. The adapters in `src/git/adapters/` and `src/github/adapters/` own and verify Ralphie's operations, including non-force push, checkpoint restore, and remote rechecks.

Agent output is structured: results are zod-validated values (the harness's native schema output where it has one, otherwise a final fenced JSON block, with bounded correction turns), not prose. Prose or premature termination does not count as completion.

The `harness` context owns the provider-neutral port, the service that runs sessions, and one CLI adapter per harness (Claude Code, Codex, pi, OpenCode). Every agent session goes through `runtime.harness`, which applies the read-only fingerprint guard and skill injection; never bypass it. `config` supplies the YAML settings; the `harnesses` and `roles` keys assign a harness, model, and effort to each of the seven roles (`triager`, `hand-off-verifier`, `implementer`, `fixer`, `standards-reviewer`, `spec-reviewer`, `resolution-verifier`). Role-to-session mapping and access modes live in `src/agent/sessions.ts`. A new adapter must pass `tests/contracts/harness-adapter.contract.ts` and be registered in `makeHarnessAdapters` in `runtime.ts`.

Sessions run Matt Pocock's skills from the pinned, hand-edit-forbidden copy in `vendor/mattpocock-skills/` (change it only with `bun run skills:sync`; local changes belong in prompt overlays, see ADR-0002). Hand-offs are the only way an issue is handed back to a human: they live in `issues/domain/hand-off.ts`, `issues/app/hand-off.ts` and `github/adapters/hand-off.ts`, and every comment Ralphie posts goes through `withDisclaimer`.

Progress (`src/progress/adapters/`) is presentation-neutral: the coordinator records harness-neutral progress and session events in the run's event log and, with `--output json`, writes the same records as JSON Lines; `lifecycle.ts` formats the stderr lines. `drain` and `ralphie run` hold the run-history lock (`src/run/app/lock.ts`, `RunLockStore` port); the server publishes its token-free URL in it.

Run state, the event log (with session transcripts) and recovery artifacts live in run history at `$XDG_STATE_HOME/ralphie/runs/<owner>/<repo>/<run-id>/` (default `~/.local/state`), outside the workspace; finished runs are cleaned up per repository by `history.autoCleanup` and `history.keep`. Agent config and credentials are never stored there; each harness CLI keeps its own login and credentials, and the `harnesses`/`roles` config keys choose the harness, model and effort per role.

## Testing conventions

- Use in-memory fakes, following the patterns already in `tests/`. `tests/contracts/` holds shared behavioral suites that both the fakes and the real adapters must pass (e.g. `RunEventLog`, `IssueArtifactStore`). When adding a port implementation, run it against the matching contract suite.
- A test importing a module doesn't make that module part of the runtime boundary. If `source:audit` reports something unreachable, test it through the production seam rather than adding an import just to satisfy the audit. The intentional `scripts/build.ts` → `src/build-info.ts` exceptions are documented in `docs/development.md`.

## Documentation ownership

Each fact belongs on one page under `docs/`. Don't add contracts to the root README. The pages are: config keys and removed flags (`configuration.md`), CLI options (`cli-reference.md`), routing and delivery (`workflows.md`), mutation boundaries (`safety.md`), output, state, and recovery (`operations-and-recovery.md`), components (`architecture.md`), and publishing, the live smoke script, and vendored-skill syncing (`development.md`). Update `CHANGELOG.md` when the command surface, the output shape, the run-state version, or the recovery contract changes.

Releases: bump `package.json` `version` and `CHANGELOG.md`, then push a `v<x.y.z>` tag. The publish workflow handles the rest.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues, operated via the `gh` CLI. `docs/agents/issue-tracker.md` is the read-only guide Ralphie sessions receive; maintainers write to the tracker with `gh` directly.

### Triage labels

Triage uses the five canonical labels (needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (one GLOSSARY.md + docs/adr/ at the repo root). See `docs/agents/domain.md`.
