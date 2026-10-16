# Architecture

This page is for contributors and maintainers who need the runtime and domain
boundaries, component map, or source locations. It is the authoritative
architecture overview. Return to the [documentation index](README.md).

## Runtime boundaries

Ralphie uses Bun's built-in argument parser and native promises. Services are
assembled as an explicit dependency object, which keeps the runtime small and
makes tests straightforward without a framework-specific execution model.

```mermaid
flowchart LR
    U[Operator] --> CLI["Inbound adapter<br/>command.ts / cli.ts / options.ts"]
    U --> WEB["Browser app<br/>web/"]
    WEB --> SRV["Local HTTP server<br/>server context"]
    CLI --> CTX["Bounded contexts<br/>agent · config · git · github · harness · issues<br/>process · progress · run · server · workflow · workspace"]
    SRV --> CTX
    CTX --> PORTS["<context>/ports.ts + /domain"]
    PORTS -. implemented by .-> AD["<context>/adapters/"]
    AD --> GH[GitHub API]
    AD --> REPO[Workspace checkout]
    AD --> LLM[Harness CLIs]
    AD --> DISK[State, artifacts, diagnostics]
    AD --> TERM[Terminal or JSON Lines]
```

Each bounded context owns its contract, domain model, and adapters together:
`<context>/ports.ts` (and `issues/domain/`) declares the core-owned types,
`<context>/adapters/` implements them, and application logic lives beside them
(`issues/app/`, `agent/`, `workflow/`). `src/runtime.ts` is the composition root
that binds concrete adapters into the runtime bundle.

| Context | Location | Responsibility |
| --- | --- | --- |
| `agent` | `src/agent/` | Prompts, structured-output and text-task helpers, and the role-to-session mapping (access mode, timeouts) over the harness port. Kept apart from `harness` on purpose: `agent` holds Ralphie's own prompts and role policy, while `harness` stays provider-neutral session plumbing that knows nothing about issues. |
| `config` | `src/config/` | YAML configuration: the zod schema (`settings.ts`), layering and `--set` overrides (`load.ts`, `overrides.ts`), and the file-reader port with its Bun YAML adapter. |
| `harness` | `src/harness/` | Provider-neutral harness port (session request, events, typed failures, structured results), the service that runs sessions and repairs invalid results, and one CLI adapter per harness (Claude Code, Codex, pi and OpenCode). Every workflow session runs through it with the read-only fingerprint guard and skill injection; the session environment inherits Ralphie's GitHub and git authority (see [Safety](safety.md#session-authority)). `app/roles.ts` resolves the configured role assignments. The vendored skills live in `vendor/mattpocock-skills/` (see [Development](development.md#vendored-skills)). |
| `github` | `src/github/` | Issue value objects, repository slug parsing, and the Octokit/`gh` adapters. |
| `git` | `src/git/` | Checkout preparation, checkpoints, issue operations, invariants, and remote-safety adapters. |
| `issues` | `src/issues/` | Domain (`domain/`), executors and artifact/recovery logic (`app/`), filesystem adapters (`adapters/`). |
| `progress` | `src/progress/` | `ports.ts` contract plus one coordinator adapter that records progress and session events in the run's event log and, with `--output json`, writes the same records to stdout as JSON Lines. The `lifecycle` helpers format the stderr lines. It handles only harness-neutral session events and imports nothing from `agent` or a harness adapter. |
| `run` | `src/run/` | Versioned run-state schemas, the state/event-log ports, and their adapters. |
| `server` | `src/server/` | The browser boundary: pure `app/` modules apply the request guard, exchange launch tokens for cookies, and route the repository, config, runs and live-stream APIs, accepting `Request` and producing `Response`; `adapters/http.ts` binds `Bun.serve` and serves the built `dist/ui` assets. |
| `process` | `src/process/` | Bounded command runner port (timeout, abort, stdin, streamed stdout lines), the helper, and its adapter. |
| `workspace` | `src/workspace/` | Path expansion, the workspace port, and the protected-removal adapter. |
| `workflow` | `src/workflow/` | Issue-workflow orchestration, the runtime bundle port, and exit-code policy. |
| Browser app | `web/` | The React 19 operator UI over the server API: repository rail, Run and History tabs, transcript pane, and the config editor. Browser code uses `fetch`/`EventSource` only in `web/src/api/` and imports `src/` types only. |
| Inbound adapter | `src/command.ts`, `src/cli.ts`, `src/options.ts` | CLI parsing, terminal detection, the `ralphie run` server assembly, and the top-level error boundary. |
| Composition root | `src/runtime.ts` | Builds concrete adapters and exposes them as the workflow runtime bundle. |
| Shared kernel | `src/shared/` | Errors and terminal-control sanitization used by every context. |

Dependency direction is one-way. Contexts import each other's `ports.ts`,
domain modules and pure `app/` helpers (no I/O, no process or vendor imports),
never another context's `adapters/`; only the composition root
(`runtime.ts`, `command.ts`) instantiates adapters. Non-adapter code imports no
`node:fs`, `node:child_process`, vendor SDK, or process stream. The `issues`
context defines its file-system ports (`IssueArtifactFileSystem`,
`RecoveryFileSystem`) in `issues/app/` and its node implementations live in
`issues/adapters/`, so the atomic-write and diagnostic logic never touches
`node:fs`. Adapters receive their dependencies instead of constructing them:
the GitHub capability adapters share one adapter-owned session, git adapters
receive the command runner, and the run receives a composition-resolved
`RunLayout` plus injected `Clock` and `IdGenerator`, so no application code
reads the clock, generates ids, or composes workspace paths itself.
Cross-cutting composed services such as native dependency resolution and issue
preparation live in `issues/app/`, and `workflow/ports.ts` exposes the
driving `IssueWorkflow` port that the CLI invokes.

The progress contract lives in `src/progress/ports.ts`; `src/progress/adapters/`
implements it and is imported only by the composition root. `src/command.ts`
takes the run-history lock (`src/run/app/lock.ts`, file access behind `RunLockStore`) and passes one shared `RunEventLog` to the
coordinator (for persistence) and the runtime (the run closes it before
removing the workspace). `tests/architecture.test.ts` enforces the adapter
import rules, the no-I/O rule for non-adapter code, the Octokit confinement
(the `github` context is the only place the SDK appears), composition-root
isolation, and process-stream ownership. `tests/contracts/` holds the shared
behavioral suites that both the in-memory fakes and the live adapters pass: the
`RunEventLog` and `IssueArtifactStore` suites, the harness adapter suite that
every `HarnessAdapter` must pass (`harness-adapter.contract.ts`), and the
harness service suite (`harness-service.contract.ts`).

## Skill injection

For each session, skill injection copies the pinned skills into the harness's
project skills location (`SKILL_SUPPORT` in `src/harness/app/skill-injection.ts`),
shadows any same-named repository skill until the session ends, and adds the
copies to `.git/info/exclude`. The spec also allows a per-invocation skills
option where a harness has one. Of the four, only pi does (`--skill <path>`).
Claude Code's `--plugin-dir` would load the skills as a plugin and rename them
`plugin:name`, and Codex and OpenCode have no such flag. Ralphie therefore uses
the project location for every harness, so shadowing and exclusion live in one
place. A new harness adds one `SKILL_SUPPORT` entry, its location and invocation
syntax together.

## OpenCode adapter findings

Spike against OpenCode v2.0.22 (the published docs mostly describe v1). The recorded streams live in `tests/harness/fixtures/opencode/`.

- **Invocation**: `opencode run --standalone --format json`, prompt on stdin (with no message it prints an `error` event, "You must provide a message"). `--standalone` starts a private server, so the invocation's working directory and environment apply; the background service is shared and is never used.
- **Events**: one JSON object per line: `step_start`, `text` (whole block), `tool_use` (one event with input and output once the tool finished; `state.status` is `completed` or `error`, and a tool can report failure through `metadata.metadata.error` while `completed`), `step_finish` (`tokens` and `cost` per step) and `error` (`error.type` such as `provider.no-route` or `provider.quota`). There is no terminal result event, so a run succeeded when it exited 0, printed no `error` event and produced text. An error makes the process exit 1.
- **Usage**: the adapter sums every `step_finish` into one usage event per turn. `cost` is 0 for the recorded runs, so `costUsd` is omitted then. There is no budget cap flag.
- **Sessions**: `--session <id>` resumes, or creates the session when it does not exist. Session ids look like `ses_...`.
- **Model and effort**: `--model provider/model#variant`; the variant plays the part of effort and is only applied together with a model.
- **Access**: there is no sandbox. Read-only uses `--agent plan`, which denies edit tools but still allows shell commands, so it is not a hard guarantee. `--auto` approves every permission that is not denied and is the only editing mode; `safe` is refused with an `access` failure before anything runs. Without `--auto` a headless run cannot answer approval prompts.
- **Structured output**: none native. The service falls back to the fenced JSON block protocol.
- **Skills**: a skill under `.opencode/skills/<name>/` is loaded headlessly through the `skill` tool (recorded in `skill.jsonl`). Skills hidden from the model (user-only) were not tested.
- **Not verified live**: the spike had no usable model credits, so a successful read-only `--agent plan` run, resuming with `--session`, and user-only skills headlessly are untested against the real CLI. The recorded success streams come from earlier notes; only the error streams were recorded fresh. Until that run passes, startup refuses OpenCode unless the configuration sets `harnesses.opencode.experimental: true` (`UNVERIFIED_HARNESSES` in `src/harness/ports.ts`). Run [the live smoke script](development.md#live-smoke-script) with `--harness opencode` to verify it, and drop it from that list once it passes. The smoke script opts in on its own.

## Dependency and side-effect rules

Sessions handle reasoning and code edits; Ralphie's deterministic services own
the intended commit, push, tracker mutation, and delivery sequence. Prompts
instruct sessions not to commit, push, or mutate GitHub (see
[Session authority](safety.md#session-authority)). The adapters under `src/git/adapters/` and
`src/github/adapters/` perform Ralphie's side effects and verify their
invariants. The explicit runtime object makes this intended workflow
testable without a framework-specific execution model.

The `GitRepositoryFactsService` port in `src/git/ports.ts` reads HEAD, branch, status, recent log, and tracked files so read-only prompts, whose sessions may not be able to run Git, receive them as a `<repository-facts>` block.

Agent configuration is separate from run state: the
`harnesses` and `roles` configuration keys choose the harness, model, and
effort per role, and each harness CLI keeps its own login and credentials.
Ralphie never stores agent configuration under the
workspace or run history. Run state, the event log and recovery artifacts
belong in run history (`$XDG_STATE_HOME/ralphie/runs/`), which only
`src/run/adapters/layout.ts` knows the location of.

For workflow behavior and the agent/deterministic boundary, see [Workflows](workflows.md)
and [Safety](safety.md). For state transitions and retained diagnostics, see
[Operations and recovery](operations-and-recovery.md).

## Distribution boundary

Ralphie's only distribution channel is the published npm package (see
[Getting started](getting-started.md#published-package)); the former native
binary, installer, Homebrew, and container distribution machinery was removed.

The package boundary is the bundled `dist/ralphie.js` CLI reached from
`index.ts` through `src/cli.ts`, `src/command.ts`, and runtime assembly. Tests
and helper probes are verification-only consumers. In particular, a type-only
import can document or check a contract but does not make a module runtime
reachable. The deterministic source audit is described in
[Development](development.md#source-reachability-boundary) and runs as part of
the normal check gate.

## Source map

| Concern | Primary source |
| --- | --- |
| Configuration schema, layering, and file loading | `src/config/` |
| Public trigger and flags | `index.ts`, `src/cli.ts`, `src/command.ts`, `src/options.ts` |
| Runtime dependency assembly | `src/runtime.ts` |
| Run orchestration, queue, state transitions | `src/workflow/workflow.ts`, `src/issues/domain/queue.ts` |
| Issue execution routing | `src/issues/app/issue-routing.ts`, `src/issues/app/execution-model.ts` (outcomes and execution context) |
| Hand-offs | `src/issues/domain/hand-off.ts`, `src/issues/app/hand-off.ts`, `src/github/adapters/hand-off.ts` |
| AFK triage | `src/workflow/triage-phase.ts`, `src/issues/app/triage.ts`, `src/github/adapters/triage.ts` |
| Implementation/review/delivery | `src/issues/app/implementation-executor.ts` (attempts and delivery), `src/issues/app/implementation-attempt.ts` (prompt, result, retry policy), `src/issues/app/candidate-review.ts` (candidate commits and the two-axis review gate), `src/issues/app/verification.ts`, `src/git/adapters/issue-operations.ts`, `src/git/adapters/remote-safety.ts` |
| GitHub issue closure and read-only native hierarchy/dependencies | `src/github/adapters/issue-mutations.ts`, `src/github/adapters/issue-relationships.ts` |
| Role assignments, session requests, and structured results | `src/harness/app/roles.ts`, `src/agent/` |
| Harness sessions, structured results, and the harness adapters | `src/harness/ports.ts`, `src/harness/app/`, `src/harness/adapters/` |
| Git checkpoints, safety, and branches | `src/git/` |
| Durable run state, artifacts, diagnostics, and event audit | `src/issues/app/artifacts.ts`, `src/issues/app/recovery.ts`, `src/run/`, `src/issues/adapters/` |
| Driving port and runtime bundle | `src/workflow/ports.ts`, `src/runtime.ts` |
| Execution contracts, presentation, and exit semantics | `src/*/ports.ts`, `src/progress/adapters/` (JSON Lines and lifecycle lines), `src/workflow/exit-code.ts` |

## Browser application

The React 19 application lives in `web/`, outside the server's `src/` tree. Its
TypeScript configuration provides DOM types without Bun globals; browser tests
use a separate configuration. The server never imports browser modules. Browser
imports from `src/` are type-only and target ports or domain modules. Browser
code uses no Node, Bun, lockfile or harness SDK modules. Network access (`fetch`
and `EventSource`) belongs in `web/src/api/`. Projection code in
`web/src/projection/` receives time and identity as inputs. Architecture tests
enforce these boundaries.

The browser bundle is built ahead of time into `dist/ui`. UI dependencies are
development dependencies because the browser consumes emitted assets. Tailwind
v4 and the hand-written shadcn `radix-nova` configuration live in `web/`;
complexity checks are disabled only for copied components under `components/ui`
and `components/ai-elements`.

## Local HTTP server

The `server` context owns the browser boundary. Pure `server/app/` modules apply
the Host, Origin and fetch-metadata guard, exchange launch tokens for cookies,
route authenticated requests and attach response security headers. They accept
`Request` and produce `Response` without opening a socket. API handlers are
injected so later server features can consume other contexts through their ports.

`server/adapters/http.ts` binds `Bun.serve` and resolves the built `dist/ui` assets
relative to its module, checking both path traversal and symlink containment.
Extensionless browser paths receive the HTML shell; unknown API paths receive a
JSON error. Token generation and opening the system browser have separate
adapters. The command binds the listener before acquiring the shared run-history
lock and publishes only its token-free URL in that lock.

### Runs API and live stream

`server/app/runs.ts` is the server's run manager. It holds the runs this process
executes, enforces one active or interrupted run per repository, and drives each
run's controls through the run-control port (`run/ports.ts`). A run starts through
the same prepare-then-execute path as `drain`: the command checks configuration and
harnesses, then runs the workflow with the shared runtime, the live issue-settings
reader and the run's control. Every server run shares the process slot pool.

`server/app/runs-api.ts` routes `/api/runs`, `/api/repositories/:owner/:repo/runs`
and `/api/stream`. `server/app/stream.ts` builds one client's SSE body, and
`server/app/sse.ts` holds the pure framing and line-indexed record parsing.
`server/app/changes.ts` fans server-level changes out to open streams. The
events adapter (`server/adapters/run-events.ts`) reads `events.jsonl`; the
command passes it the path, so the server context imports no other context's
adapter.

Request and response shapes are plain types in `server/ports.ts`, shared by the
browser. Run history (`run/`) is never written by the server's routes except
through the run manager, `RunHistory` port.


## Problem reports

The `reports` context owns diagnostic projection/redaction, persisted report and
repair-job states, serial background execution and repair-session contracts. Its
filesystem adapter stores local reports independently of run history. The server
adapts its services at `/api/reports`; the browser previews bundles and polls job
progress. Report sessions use the ordinary runtime harness, skill injection and
read-only fingerprint guard. Git adapters prepare and publish managed repair
checkouts; GitHub adapters create issues, forks and upstream PRs. Models edit and
review; deterministic services own verification, commits, push and delivery.
