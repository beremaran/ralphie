# Ralphie web UI: library fit

> **Historical, pre-1.0 research.** This file records the state of the code when
> it was written. The terminal UI, direct push and prune-to-20 it describes as
> current are history; see `docs/architecture.md` and `docs/workflows.md` for
> the built 1.0 design.

Research date: 2026-10-13. Builds on `docs/research/ai-web-ui-frameworks.md` (the general survey; not repeated here). Companion file `docs/research/ralphie-web-ui-shell.md` covers the non-AI shell (routing, tables, state, build). Where this file and that one differ on build tooling, see section 5.4.

Repo-relative paths below are relative to `/Users/beremaran/projects/ralphie`. Versions and dates come from the npm registry (`https://registry.npmjs.org/<pkg>`) and GitHub API as read on 2026-10-13. Claims marked **verified** were checked by running code in a scratch directory (outside the repo, since deleted); claims marked **doc** come from a primary doc page; claims marked **source** come from reading published package files or upstream source.

## 1. Summary and recommendation

Ralphie needs a monitoring console, not a chat app. The one chat-shaped part is the per-session transcript (assistant text, reasoning, tool calls and results, errors). Everything else (queue, run list, outcomes, usage, pause and stop) is dashboard-shaped. There is no composer, no user message to sessions, and no approval flow, because the harness event stream has no approval events (`src/harness/ports.ts:86-93`).

**Primary stack (recommended):**

- **React 19** (MIT), written as a Ralphie-owned SPA. React 19.3.0 published 2026-09-09.
- **Bun for everything**, no Next.js and no Vite required. `Bun.build` with `target: "browser"` bundled a React 19 TSX app with CSS in the scratch test (verified). The server is a `Bun.serve` adapter that serves the static bundle, returns JSON for run history and state, streams live records over **SSE**, and accepts control actions over **POST**. No WebSocket is needed.
- **Dashboard and layout:** shadcn/ui components copied into the repo (MIT; CLI 4.21.4, 2026-10-07), with Tailwind.
- **Transcript:** AI Elements components (Apache-2.0, copied in via the shadcn registry), used **standalone**: `Conversation`, `Message`, `Reasoning`, `Tool`, `CodeBlock`, with `Streamdown` for markdown. They need no `useChat` or chat provider, and they import types only from `ai`. The data model is AI SDK `UIMessage` parts, built by a Ralphie-owned projection from `SessionEvent`. No AI SDK runtime, transport or server is used.
- **Wire format:** Ralphie's own records. The `--output json` and `events.jsonl` shapes (`session_event` and progress records) are already the stable contract (`src/progress/adapters/plain-transcript.ts:21-31`, `src/run/ports.ts:11-18`). The web adapter streams those same records; it does not add a second protocol.

**Fallback:** assistant-ui (MIT, `@assistant-ui/react` 0.15.28, 2026-10-12) for the transcript only, using `ReadonlyThreadProvider` with a static `ThreadMessage[]`. It is verified in its docs to support read-only transcripts with no composer actions. Choose it if the AI Elements copy-in code proves a burden. It is pre-1.0, so expect API churn.

**Stable seam:** the projection from Ralphie records to a UI model (pure TypeScript, no I/O) is the asset worth protecting. The component library is swappable behind it. Either primary or fallback can replace the other without touching the adapter, the records or the run.

**Not recommended for Ralphie:**

- **CopilotKit.** The documented production path for a custom AG-UI agent (`selfManagedAgents`) is in its Enterprise Intelligence tier and needs licensing; `agents__unsafe_dev_only` is dev-only (doc: https://docs.copilotkit.ai/claude-sdk-typescript/backend/self-managed-agents). Its human-in-the-loop features solve a problem Ralphie does not have.
- **OpenAI ChatKit** (hosted web component, vendor-coupled), **LangChain agent-chat-ui** (LangGraph-only), **NLUX** (licence terms in the prior survey), **assistant-ui's hosted cloud** (optional, not needed).
- **AG-UI as the wire contract, for now.** It is a sound open spec (MIT, `@ag-ui/core` 1.0.2, 2026-10-05), and section 4 gives a mapping, but it adds a translation layer over records Ralphie already emits, and it assumes one agent run per thread. Revisit only if a third-party client needs AG-UI.

## 2. What Ralphie is, from the code

### 2.1 Session event shape

- `SessionEventContext` carries `sessionID`, `directory`, `harness`, and optional `title`. It has **no `role` and no issue number** (`src/harness/ports.ts:13-22`).
- Event union (`src/harness/ports.ts:86-93`):
  - `session_started` and `session_finished` (`:25-32`).
  - `assistant_text` with `kind: "text" | "thinking"`, `text`, and `done`. Fragments of one kind concatenate until `done: true` (`:34-47`).
  - `tool_call` with `callId`, `name`, `input`. Names and inputs are harness-native (`:49-56`; `docs/operations-and-recovery.md:77-116`).
  - `tool_result` with `callId`, `name`, `output`, `isError` (`:58-65`).
  - `error` with `message` (`:67-71`).
  - `usage` with input and output tokens, optional cache tokens and `costUsd`. Consumers sum the events (`:73-84`).
- `SessionEventListener` receives `(event, context)` (`:95-98`). The harness service builds the context and emits (`src/harness/app/harness-service.ts:238-247`). `request.role` is available there (`SessionRequest.role`, `src/harness/ports.ts:150`) but is dropped from the context.
- The persisted form is `SessionEventRecord` (`src/run/ports.ts:11-18`), written as `{"type":"session_event", sessionID, directory, harness, title?, event}` (`docs/operations-and-recovery.md:77-116`).

**Harness streaming granularity (important).** No adapter currently emits token deltas:

- Claude Code runs `--output-format stream-json` (`src/harness/adapters/claude-code.ts:44-45`) without partial messages, and its reader says whole content blocks arrive per message (`src/harness/adapters/claude-code-stream.ts:81-83`).
- Codex emits whole `agent_message` and `reasoning` items with `done: true` (`src/harness/adapters/codex-stream.ts:84-93`).
- pi emits a finished turn as one delta (`src/harness/adapters/pi-cli-stream.ts:44`).

So "live streaming" in any UI is block-level today. The docs' claim that the TUI "streams assistant text as it arrives" (`docs/operations-and-recovery.md`, Progress output) holds only at block granularity for these harnesses.

### 2.2 Progress events and queue

- `ProgressUpdate` and `ProgressEvent` (runId and timestamp stamped), `ProgressStage` (about 27 values, including `issue-execution`, `implementation`, `review`, `review-fix`, `hand-off`) and `ProgressStatus` (`started`, `succeeded`, `failed`, `skipped`, `hand-off`, `info`) are in `src/progress/ports.ts:10-70`.
- Progress events carry `issue` (number and title), `current` and `total` queue positions, `attempt` and `maxAttempts`, and `details` (`src/progress/ports.ts:53-64`). That is enough to drive a queue view.
- `ProgressCoordinator` returns `progress`, `sessionListener`, an optional `control`, `ready` and `dispose`. Only the interactive adapter provides `control` (`src/progress/adapters/coordinator.ts:23-31`). The factory picks one adapter by mode (`:97-105`), and `withSessionLog` appends every session event to the run log, whatever the mode (`:81-94`).

### 2.3 The TUI: sidebar, transcripts, pause and stop

- Full-screen OpenTUI app. The issue sidebar lists every queued issue with a status glyph, and a transcript pane follows the active issue (`src/progress/adapters/tui.ts:172-176`; sidebar paint `:345`). Each issue keeps its own transcript, capped at `MAX_TRANSCRIPT_LINES = 400` (`:70`). The cap affects only the screen, not `events.jsonl`.
- Controls are key handlers: `p` toggles pause, `s` requests stop, `q` quits (`:85-87`, `:501-531`). The queue starts **paused** (`:199`). Pause and stop are read only between issues through `RunControl.waitForQueue` and `stopAfterCurrent` (`src/run/ports.ts:33-44`; consumed in `src/workflow/workflow.ts:67-75`, `:1300`, `:1323`). `q` sends SIGINT (`:495`), which is the only way to cancel an in-flight session.
- `RunControl` state (`paused`, `stopRequested`, resume waiters) lives inside the TUI adapter (`:199-200`, `:532-540`). **Plain and JSON modes have no control at all.** A web control surface would have to duplicate or extract this state machine.

**Defect to avoid (verified by reading, not reproduced live).** The TUI attributes every session event to `activeIssue`, not to the session. `streamDelta` keys on `activeIssue` (`tui.ts:612-626`), `onToolCall` and `onToolResult` do the same (`:646`, `:660`), and only the session header uses `context` (`:689-705`). Reviewers run in parallel (`src/issues/app/candidate-review.ts:412`, `Promise.allSettled` over `standards-reviewer` at `:415` and `spec-reviewer` at `:423`), so their output interleaves under one issue transcript with one header per session. A web projection must key on `sessionID`.

### 2.4 Roles and sessions per issue

- Seven roles: `triager`, `hand-off-verifier`, `implementer`, `fixer`, `standards-reviewer`, `spec-reviewer`, `resolution-verifier` (`src/harness/ports.ts:101-109`). Editing roles are `implementer` and `fixer` (`:114-117`). Access is `read-only`, `safe` or `yolo` (`:146`).
- Each role's harness, model, effort and approval come from configuration (`src/harness/app/roles.ts:7-13`; role-to-session mapping in `src/agent/sessions.ts:44-47`, `:62-93`).
- Sessions per issue (titles from source): `Triage issue #N` (`src/issues/app/triage.ts:141`), `Implement issue #N` (`src/issues/app/implementation-executor.ts:234`), `Repair verification for issue #N (attempt K)` (`src/issues/app/candidate-review.ts:188`), `Review standards for issue #N (attempt K)` and `Review spec for issue #N (attempt K)` (`:415`, `:423`, concurrent), `Address review for issue #N (attempt K)` (`:584`), `Verify resolution of issue #N` (`src/issues/app/resolution-verification.ts:57`), `Verify hand-off request for issue #N` (`src/issues/app/hand-off.ts:139`). Attempt and review-round limits are `limits.implementationAttempts`, `limits.reviewRounds`, `limits.verificationFixes` (`src/command.ts:446` and surrounding lines).
- Issues run sequentially (`docs/operations-and-recovery.md:15-16`). Sessions within an issue are sequential except the reviewer pair.

**Gap.** Titles encode the issue number and attempt, but nothing machine-readable links a session to its role or issue. A projection can use the sequence of progress events (as the TUI does) or parse titles, both fragile. The clean fix is to add `role` and `issue` to `SessionEventContext`. That changes the output shape, so `CHANGELOG.md` and `docs/operations-and-recovery.md` must be updated (AGENTS.md).

### 2.5 Run state and event log on disk

- Location: `$XDG_STATE_HOME/ralphie/runs/<run-id>/`, defaulting to `~/.local/state`, absolute-path check included (`src/run/adapters/layout.ts:14-24`; `docs/operations-and-recovery.md:118-130`).
- Layout (`src/run/adapters/layout.ts:27-50`): `state.json` (line 39), `events.jsonl` (line 40), `issues/<n>/artifacts.json`, and diagnostics directories (`docs/operations-and-recovery.md:118-190`).
- `events.jsonl` is append-only JSON Lines, one `appendFileSync` per record (`src/run/adapters/event-log.ts:6-23`). It holds every progress event and every `session_event` in order, in every output mode (`docs/operations-and-recovery.md:136-141`). A live run leaves a partial last line until the record is written, so a reader must tolerate it.
- `state.json` is versioned: `RUN_STATE_VERSION = 15` (`src/run/state.ts:12`), validated by `runStateSchema` (`:219-222`), written atomically (`src/run/adapters/state.ts:8-40`). It holds repository and branch, role assignments, queue and completed numbers, outcomes, active issue and stage, checkout, and `updatedAt` (`src/run/state.ts:174-217`). **A state file from another version fails validation**, so an older run must still show its `events.jsonl`.
- "Ralphie never loads a previous run's state" (`docs/operations-and-recovery.md:189`). History is therefore a read-only consumer, which is a good fit for a browser.
- Retention: `RUN_HISTORY_LIMIT = 20` (`src/run/adapters/run-history.ts:5`), pruned by mtime at run start (`:20-52`; called from `src/command.ts:358-374`). Two concurrent runs could prune each other's history. That risk already exists.
- Run history is not redacted: "session transcripts are never redacted" (`docs/operations-and-recovery.md:68-70`). A web server that exposes it inherits that sensitivity.

### 2.6 Process, runtime, packaging, architecture rules

- Bun runtime: `package.json` `engines.bun >=1.3.0`; local Bun 1.3.14; latest Bun 1.4.3 (2026-10-10, registry).
- Bundle: `scripts/build.ts` runs `Bun.build` with `target: "bun"`, entry `./index.ts`, output `dist/ralphie.js`, and `external: ["@opentui/core"]` (`scripts/build.ts:28-34`). `package.json` `files` allowlists `dist/ralphie.js`, docs, and `vendor/mattpocock-skills` (`package.json:14-29`). `@opentui/core`, `octokit`, `proper-lockfile` and `zod` are runtime dependencies.
- Architecture (`tests/architecture.test.ts`):
  - adapters are imported only by the composition root or their own context (test at `:81`); the progress adapter only by `command.ts` or `runtime.ts` (`:145-160`).
  - non-adapter code must not import I/O modules: `IO_MODULES` at `:70-75` includes `node:fs`, `node:child_process`, and `bun` (`:74`), enforced at `:101-108`.
  - only `cli.ts`, `command.ts` and `progress/adapters/` may write to process streams (`:192-207`).
  - the test scans `.ts` files only (`sourceFiles`, `:14-19`, filter at `:18`). **`.tsx` files are not scanned.**
- TypeScript: `tsconfig.json:30` includes `index.ts`, `src/**/*.ts`, `tests/**/*.ts` and `scripts/**/*.ts`. **`.tsx` under `src/` is not typechecked** unless the include list changes. `jsx: react-jsx` is already set (`tsconfig.json:8`).
- `bun run source:audit` (`package.json` script) runs `scripts/source-reachability.ts`, which classifies every `src/**/*.ts` module and fails on orphaned modules. Only `bun run check` runs it, not CI (`docs/development.md:18-20`, `:108-114`).

### 2.7 Where a web UI would fit

- The progress context owns presentation adapters: "`src/progress/` implement the contract and own every formatting decision" (`src/progress/ports.ts:1-8`), and `docs/architecture.md` lists progress as "renders only harness-neutral session events." A web viewer is another presentation adapter.
- Live controls require the process that runs the queue. History browsing does not.

## 3. Requirements derived from the code

| # | Requirement | Shape | Data source |
|---|---|---|---|
| R1 | Live run header: repo, branch, paused or stopping, elapsed | Dashboard | Progress events; `RunControl` state |
| R2 | Issue queue sidebar with statuses (queued, active, completed, failed, hand-off, skipped), attempt and review counts | Dashboard | Progress events (`src/progress/ports.ts:53-64`), `state.json` queue and outcomes |
| R3 | Per-session transcript: assistant text (markdown), thinking, tool call and result rows, session errors, usage | **Chat-shaped** (message list, not a composer) | `session_event` records |
| R4 | Several sessions per issue, visibly separated (reviewers run in parallel) | Dashboard + transcript grouping | `sessionID`; needs `role` and issue added (section 2.4) |
| R5 | Pause, resume and stop-after-current, with the same semantics as the TUI | Dashboard controls | POST to the running process, mapped onto `RunControl` (`src/run/ports.ts:41-44`) |
| R6 | Browse past runs (last 20): outcomes, dates, counts, per-issue transcripts | Dashboard + replay | `state.json` (version-gated) and `events.jsonl` |
| R7 | Replay a finished run's transcript read-only, with no composer and no send, edit, branch or regenerate | Chat-shaped, read-only | `events.jsonl` |
| R8 | Usage and cost totals per session, per issue and per run | Dashboard | Sum of `usage` events (`src/harness/ports.ts:73-84`) |
| R9 | Hand-off details: reason, summary, evidence, questions, artifact paths | Dashboard detail | `state.json` outcomes and `artifacts.json` |
| R10 | Localhost only; no authority over git or GitHub from the browser | Safety | `docs/safety.md:148-178`, ADR-0005 |

**Not required:** a composer or user messages to sessions; attachments; branching, editing or regeneration; approval gates (no such events; `src/harness/ports.ts:86-93`); thread persistence or hosted storage; multi-user auth.

**Chat-shaped:** R3, R7 (message list, streaming markdown, reasoning, tool rows, auto-scroll). The composer, branching and approval parts of chat libraries are unused.

**Dashboard-shaped:** R1, R2, R4 (grouping), R5, R6, R8, R9, R10. Tables, lists, badges, buttons, tabs and split panes; none of these is provided by a chat library.

## 4. Candidate fit

### 4.1 Prior survey's open questions, resolved

| # | Question (from prior survey) | Resolution | Source |
|---|---|---|---|
| 1 | assistant-ui approval or interrupt API? | `respondToApproval({approved, reason?})`, `addResult`, and `human()`/`resume()` exist. Approval gates need the AI SDK v7 runtime (`toolApproval`) or `LocalRuntime`. Not needed for Ralphie. | doc: https://www.assistant-ui.com/docs/tools/tool-ui |
| 1b | Can assistant-ui render without a composer? | Yes, via `ReadonlyThreadProvider` with a static `messages: ThreadMessage[]`; `capabilities.answerToolCall` is `false`, so controls disable themselves. The `ExternalStoreRuntime` alone keeps a composer and requires `onNew`; `isDisabled` blocks typing, which is not a removal. | doc: https://www.assistant-ui.com/docs/runtimes/custom/external-store, https://www.assistant-ui.com/elements/shared-conversation, https://www.assistant-ui.com/docs/tools/multi-agent |
| 1c | Is there a read-only or replay mode in ExternalStoreRuntime? | No dedicated mode documented; use `ReadonlyThreadProvider`. | doc (same) |
| 2 | AI SDK `ai` current major and approval API | `ai` 7.0.138 (2026-10-12); 7.0.0-beta.0 was 2026-03-05. Approval is `toolApproval` on `streamText`; `needsApproval` is deprecated. Chunks `tool-approval-request` and `tool-approval-response`; `execution-denied` results. | registry; doc: https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling |
| 3 | AI Elements compatible with `ai` 7? | The published `ai@7.0.138` types define the same tool-part states AI Elements uses (`input-streaming`, `input-available`, `approval-requested`, `approval-responded`, `output-available`, `output-error`, `output-denied`). AI Elements `main` still pins `ai ^6.0.105` in `packages/elements/package.json`, but the components `import type` from `ai` only. A hand-built `UIMessage` with reasoning, text and two `dynamic-tool` parts typechecked against `ai@7.0.138` (**verified**). Full AI Elements components were not compiled against `ai` 7 (not verified). | source: `ai@7.0.138` dist; https://raw.githubusercontent.com/vercel/ai-elements/main/packages/elements/package.json |
| 4 | Can AI Elements components be used without `useChat`? | Yes. `Conversation`, `Message`, `Reasoning` and `Tool` take plain props and use their own local contexts. They import `UIMessage` or `ToolUIPart` as types only. | source: https://raw.githubusercontent.com/vercel/ai-elements/main/packages/elements/src/tool.tsx, `conversation.tsx`, `message.tsx`, `reasoning.tsx` |
| 5 | CopilotKit HITL for a custom AG-UI agent? | `useHumanInTheLoop` is in `@copilotkit/react-core/v2`. Custom agents bypass the runtime through `selfManagedAgents`, which is Enterprise-tier with licensing; `agents__unsafe_dev_only` is dev-only. `useInterrupt` is undocumented on the page fetched. Not pursued. | doc: https://docs.copilotkit.ai/reference/hooks/useHumanInTheLoop, https://docs.copilotkit.ai/claude-sdk-typescript/backend/self-managed-agents |
| 6 | AG-UI transport | The events page specifies no transport. `@ag-ui/client` 1.0.2 (2026-10-05) `HttpAgent` uses `text/event-stream` (SSE), verified in the published bundle. | doc: https://docs.ag-ui.com/concepts/events; source: `@ag-ui/client` 1.0.2 |
| 6b | AG-UI event names | The docs use PascalCase type names (`TextMessageStart`). The `EventType` enum values are `TEXT_MESSAGE_START`, `REASONING_MESSAGE_CONTENT`, `TOOL_CALL_RESULT`, etc. The prior survey's naming was correct. | source: `@ag-ui/core` 1.0.2 dist |
| 9 | MCP Apps licence | Not needed. | n/a |
| 12 | Bundling under Bun, no Next.js | React 19.3.0 TSX with a CSS import bundled with `Bun.build` into JS and CSS assets, with no Next.js or Vite (**verified**). Tailwind v4 integration with `Bun.build` not tested. | verified; doc: https://bun.com/docs/bundler/html-static |

### 4.2 Fit table

Legend: ✔ good fit, ~ partial, ✘ poor or not applicable. Dates are latest npm publish, as read 2026-10-13.

| Option | Transcript (R3, R7) | Dashboard (R1, R2, R5, R6) | Read-only, no composer | Live control path | Lock-in | Bun-friendly | Churn | Verdict |
|---|---|---|---|---|---|---|---|---|
| **AI Elements components (copied) + AI SDK `UIMessage` types** | ✔ Reasoning, Tool, Message, Conversation, CodeBlock; standalone | ~ (use shadcn for dashboard) | ✔ (components are presentational) | Ralphie's own (SSE + POST) | Low: copied source, Apache-2.0, types-only `ai` import | ✔ (verified bundling) | ~ upstream pins `ai` 6; registry package is only the CLI (1.9.0, 2026-03-12) | **Primary transcript layer** |
| assistant-ui `@assistant-ui/react` 0.15.28 (2026-10-12) | ✔ `ReadonlyThreadProvider` + `ThreadMessage[]` | ~ | ✔ documented | Own, via `ExternalStoreRuntime` if ever needed | Low: MIT, optional hosted cloud | ✔ (React) | ✘ 0.x; docs register tool UIs through `AuiConfig`/`Tools`, so expect API movement | **Fallback** |
| AI SDK UI stream protocol and `useChat` | ~ (designed for chat turns) | ✘ | ~ | ✔ built-in transport | Low, but adds a chat transport Ralphie does not need | ✔ | ✔ stable v7 | Not needed; the UI model is reused without `useChat` |
| AG-UI (`@ag-ui/core` 1.0.2, `@ag-ui/client`) | ✔ text, reasoning and tool events exist | ✔ STATE_SNAPSHOT and STATE_DELTA fit queue state | ✔ | ✔ SSE via `HttpAgent` | None (MIT, open spec) | ✔ | ~ 1.0.x, recent | Good later as an optional encoder; not the primary wire |
| CopilotKit `@copilotkit/react-core` 1.79.0 (2026-10-12) | ~ | ~ | ~ | ~ production custom-agent path is Enterprise-tier licensing | Medium-high (hosted tier for production) | ~ | ~ fast churn | **Reject** |
| OpenAI ChatKit (`@openai/chatkit-react` 1.6.1) | ~ | ✘ | ✘ | ✘ | High (hosted web component) | ✘ | ~ | **Reject** |
| LangChain `agent-chat-ui` | ~ | ✘ | ✘ | ✘ | High (LangGraph server API) | ✘ (Next.js app) | ~ | **Reject** |
| shadcn/ui (copied; `shadcn` CLI 4.21.4, 2026-10-07; MIT) | n/a | ✔ primitives: sidebar, table, badge, tabs, dialog, resizable | ✔ | n/a | None | ✔ | ✔ | **Primary dashboard layer** |
| TanStack Virtual `@tanstack/react-virtual` 3.14.17 (2026-10-12, MIT) | ✔ for thousands of transcript rows | ✔ long event lists | n/a | n/a | None | ✔ | ✔ | Add if transcripts are slow |
| TanStack Table `@tanstack/react-table` 9.3.1 (2026-10-12, MIT) | n/a | ✔ run list and per-issue outcomes | n/a | n/a | None | ✔ | ✔ | Optional; plain tables are enough at v1 |
| Streamdown `streamdown` 2.7.0 (2026-09-30, Apache-2.0) | ✔ markdown with streaming-safe partial blocks | n/a | n/a | n/a | None | ✔ | ✔ | Used by AI Elements; can be used directly |
| Hand-rolled transcript renderer on shadcn primitives | ✔ (estimated few hundred lines) | ✔ | ✔ | Own | None | ✔ | n/a | **Zero-dependency fallback** |

## 5. Event mapping

### 5.1 Ralphie records to AI SDK `UIMessage` parts

Each Ralphie session becomes one assistant `UIMessage` with `id = sessionID`. Metadata holds `harness`, `title`, `directory`, and (once added) `role` and `issue`. Part shapes and chunk names come from `ai@7.0.138` types (verified): `text-start`/`text-delta`/`text-end`, `reasoning-start`/`reasoning-delta`/`reasoning-end`, `tool-input-available`, `tool-output-available`, `tool-output-error`, `error`, `finish`, `data-*`.

| Ralphie record (`SessionEvent`) | Projection (UI model) | AI SDK UI chunk | AI SDK part and state | AG-UI event (`@ag-ui/core` 1.0.2) |
|---|---|---|---|---|
| `session_started` | create message, `id=sessionID` | `start` | session container | `SUBAGENT_STARTED{subagentRunId: sessionID, name: title}` |
| `assistant_text` kind `text`, first fragment | open text part | `text-start` + `text-delta{delta: text}` | `{type:"text", state:"streaming"}` | `TEXT_MESSAGE_START{messageId, role:"assistant"}` + `TEXT_MESSAGE_CONTENT{delta}` |
| `assistant_text` kind `text`, `done: true` | close text part (may be empty) | `text-end` | `state:"done"` | `TEXT_MESSAGE_END` |
| `assistant_text` kind `thinking` | open reasoning part | `reasoning-start` + `reasoning-delta` | `{type:"reasoning", state}`; AI Elements `Reasoning` with `isStreaming = state === "streaming"` | `REASONING_START` + `REASONING_MESSAGE_START` + `REASONING_MESSAGE_CONTENT{delta}` |
| `assistant_text` kind `thinking`, `done: true` | close reasoning | `reasoning-end` | `state:"done"` | `REASONING_MESSAGE_END` + `REASONING_END` |
| `tool_call{callId,name,input}` | new tool part, `toolCallId=callId`, `toolName=name` | `tool-input-available{toolCallId, toolName, input}` | `{type:"dynamic-tool", state:"input-available", input}`; `dynamic-tool` because names are harness-native | `TOOL_CALL_START{toolCallId, toolCallName}` + `TOOL_CALL_ARGS{delta: JSON(input)}` + `TOOL_CALL_END` |
| `tool_result{isError:false}` | complete tool part | `tool-output-available{toolCallId, output}` | `state:"output-available"` | `TOOL_CALL_RESULT{toolCallId, messageId, content: output}` |
| `tool_result{isError:true}` | fail tool part | `tool-output-error{toolCallId, errorText: output}` | `state:"output-error"` | `TOOL_CALL_RESULT` with `content` only; the error flag is lost, so use a `CUSTOM` companion event |
| `error{message}` | session error row | `error{errorText}` | rendered as a red row, not a part state | `SUBAGENT_ERROR{subagentRunId, message}`; not `RUN_ERROR`, which ends a run |
| `usage{...}` | accumulate into session and issue totals | `data-usage` (custom data part) | sum in reducer, never a running total (`src/harness/ports.ts:73-76`) | `CUSTOM{name:"ralphie.usage", value}` |
| `session_finished` | message complete | `finish` | container `done` | `SUBAGENT_FINISHED{subagentRunId}` |
| `ProgressEvent` (`stage`, `status`, `issue`, `current`/`total`, `attempt`) | queue and run reducer; not a message | n/a (dashboard state) | n/a | `STATE_DELTA` (JSON Patch) over a queue state, or `CUSTOM{name:"ralphie.progress"}` |
| `ProgressEvent` `hand-off` (`details`) | hand-off panel | n/a | n/a | `CUSTOM{name:"ralphie.hand-off"}` |

Lossy or awkward points:

- `tool_result.isError` maps cleanly to AI SDK's `output-error` state but not to AG-UI.
- Reviewer sessions need `sessionID` as the message key, not the issue. Otherwise the TUI's interleaving problem (section 2.3) returns.
- `error` should stay a row, not a tool state, because harness errors are not tied to a call.
- Usage must be summed across events, as `src/harness/ports.ts:73-76` states.
- Block-level text (section 2.1) means a `text-delta` often carries a whole block. The model is unchanged; the rendering just lacks token animation until a harness streams partials.

### 5.2 Recommendation on the wire

Stream Ralphie's own records over SSE: `{"type":"session_event", ...}` and progress events, exactly as `--output json` writes them. The browser runs the projection in section 5.1. The records are already stable and documented (`docs/operations-and-recovery.md:77-116`). AG-UI remains an optional encoder for a later third-party client.

## 6. Serving and packaging

### 6.1 Verified results (scratch, Bun 1.3.14 on macOS arm64)

1. **HTML imports in a `Bun.serve` routes table** (`routes: { "/": html }`) work, but `bun build --target=bun` **emits sibling files** (`index.html`, `index-<hash>.js`) instead of one bundle. Running the built server from a directory other than its `dist/` fails with `Bundled file "./index-….js" not found`. It only works from the directory containing those files. **Do not rely on HTML imports inside the CLI bundle.**
2. **A static file handler works from any working directory.** `Bun.serve` with a `fetch` handler reads `join(import.meta.dir, "..", "ui", path)` with `Bun.file`. Built with `bun build --target=bun --outfile=dist/ralphie.js` and run from `/`, it served `index.html` (200) and the hashed JS asset (200 `text/javascript`).
3. **SSE works.** A `ReadableStream` with `text/event-stream` delivered three `data:` frames over 900 ms. Bun's default `idleTimeout` is 10 s and the timer runs during streaming (doc: https://bun.com/docs/runtime/http/server). A live stream needs `server.timeout(req, 0)` or heartbeat comments under 10 s.
4. **Browser bundling.** `bun build src/index.html --outdir dist --minify` with React 19.3.0, `react-dom` and TSX emitted `index-<hash>.js` (0.43 MB minified, including React DOM), `index.html`, and `index-<hash>.css` as a separate asset. A `.ts` file typed against `ai@7.0.138` built and typechecked alongside it (`tsc` exit 0).
5. **Single-file HTML.** `bun build --compile --target=browser src/index.html --outdir single` produced one `index.html` with the script inlined (289 bytes for the prototype). CSS inlining was not checked.

Doc claims not verified in the scratch test: `Bun.serve` `hostname` default is `0.0.0.0` and default `port` is 3000 (doc: https://bun.com/docs/runtime/http/server). Treat as given; confirm during implementation.

### 6.2 Recommended approach

- **Server adapter:** `Bun.serve({ hostname: "127.0.0.1", port, fetch })`. Set `hostname` explicitly, because the documented default is `0.0.0.0`. Routes are explicit in a `fetch` handler:
  - `GET /` and `GET /ui/*`: static files from `dist/ui/`, with path resolution guarded against traversal.
  - `GET /api/runs`, `GET /api/runs/:id`, `GET /api/runs/:id/events`: history (read-only).
  - `GET /api/live`: SSE stream of records, with `server.timeout(req, 0)` for that request.
  - `POST /api/control` with `{action: "pause" | "resume" | "stop"}`: maps onto `RunControl`.
- **Transport:** SSE from server to browser; POST for control; no WebSocket. Control is three commands, and a one-way stream is enough. EventSource reconnects automatically (browser behaviour; not cited).
- **Security:** bind to loopback; generate a random token at start and require it on every request, including SSE; check `Host` and `Origin` against the loopback address to block DNS rebinding and cross-site POSTs. Document the control surface in `docs/safety.md` (it is a new mutation boundary) and the endpoints in `docs/cli-reference.md` (AGENTS.md documentation ownership).
- **UI build:** a `bun run build:ui` step (or extended `scripts/build.ts`) runs `Bun.build` with `target: "browser"` on `web/index.html` into `dist/ui/`. Add `dist/ui` to `package.json` `files` and to the allowlist in `scripts/package-smoke.ts` (the package check verifies the tarball allowlist, `docs/development.md:39-43`).
- **Runtime dependencies:** React, Tailwind and the components are build-time (devDependencies), since the bundle is prebuilt. The CLI's runtime dependencies stay as they are.
- **Single-file option:** if the constraint "bundles `dist/ralphie.js`" must hold literally (AGENTS.md), embed the single-file HTML from step 5 in the server bundle. Not tested end to end. Decided: `dist/ui/` as a companion directory (section 9.1).

### 6.3 Decision on build tooling

The companion doc `docs/research/ralphie-web-ui-shell.md` recommends Vite 8 with `@tailwindcss/vite`. The verified result here is that `Bun.build` covers React, TSX and CSS with no extra tool. Prefer `Bun.build` to keep one toolchain. Adopt Vite only if Tailwind v4 is hard to wire into `Bun.build` (untested; use `bun-plugin-tailwind` or the Tailwind CLI, per Bun's docs for Tailwind).

## 7. Architecture-rule implications

- **Where the adapter lives.** `src/progress/adapters/web.ts` (or `src/progress/adapters/web/`) implements the presentation contract as a sink. It is imported only by `command.ts` or `runtime.ts`, which satisfies `tests/architecture.test.ts:145-160`. It may import `progress/ports.ts`, `run/ports.ts` and `harness/ports.ts` (ports only, not their adapters).
- **Server and fs I/O must live in adapters.** The `bun` module and `node:fs` are forbidden outside `adapters/` (`tests/architecture.test.ts:70-75`, `:101-108`). Serving static files and reading `events.jsonl` therefore belong in an adapter, not in application code.
- **History reading needs a port.** Add `RunHistoryReader` to `src/run/ports.ts` (list runs, read state, read events), with a node:fs adapter at `src/run/adapters/history-reader.ts`. Core code never composes run paths; `RunLayout` remains the only path source (`src/run/ports.ts:61-74`).
- **Control state is extracted, not duplicated.** Move `paused`, `stopRequested` and the resume waiters out of `tui.ts:199-200` and `:532-540` into a pure module (for example `src/run/app/run-control.ts`). The TUI and the web adapter then share one state machine. Both must still satisfy `RunControl` (`src/run/ports.ts:41-44`).
- **Projection is pure.** `SessionEvent[] -> UI model` and `ProgressEvent[] -> queue model` belong in a pure module (no I/O, no clock). Both live and history modes use them, with the same records.
- **Clock and ids are injected.** The web adapter uses the `now` option the progress coordinator already receives (`src/progress/adapters/tui.ts:179` reads `options.now`) and never reads the clock itself (AGENTS.md).
- **The React code is outside `src/`.** `tests/architecture.test.ts` scans `.ts` only and `tsconfig.json` includes `.ts` only. Put the UI in `web/` with its own `tsconfig.json`, or extend both to `.tsx` with an architecture rule that UI code imports no `node:*` or `bun` module. Biome, which runs in `check`, covers both.
- **Reachability.** Every new `src/**/*.ts` module must be reachable from `index.ts` (`scripts/source-reachability.ts`, `docs/development.md:108-114`), so the adapter must be wired through `command.ts`. The UI tree is not under `src/`, so the audit does not see it.
- **Records change needs documentation.** Adding `role` and `issue` to `SessionEventContext` changes the JSON output shape, which means `CHANGELOG.md` and `docs/operations-and-recovery.md` (AGENTS.md). Run-state version bump only if `state.json` changes.
- **Command surface change.** A `--web` flag or `ralphie ui` subcommand changes the command surface: update `docs/cli-reference.md` and `CHANGELOG.md`.

## 8. Risks

1. **Block-level streaming.** No current adapter streams token deltas (section 2.1). The live view will look chunky. Enabling partial messages in Claude Code changes the harness adapter and must pass `tests/contracts/harness-adapter.contract.ts` (AGENTS.md).
2. **Interleaved reviewers.** The TUI misattributes concurrent session output (section 2.3). The web projection must key on `sessionID`, and the TUI should be fixed too. Not fixed by this research.
3. **Unredacted transcripts over HTTP.** Localhost only, a random token, `Host` and `Origin` checks, and no caching headers. The risk is local and cross-site, not network.
4. **Pause is soft.** Pause and stop act only between issues. A web UI that shows "paused" while a session is mid-flight must say so. The TUI footer already shows "stopping after this issue" (`src/progress/adapters/tui.ts:458-466`).
5. **Old runs are unreadable as state.** `RUN_STATE_VERSION` is 15 (`src/run/state.ts:12`); older `state.json` fails validation. The history view must degrade to events-only.
6. **Partial last line.** A live `events.jsonl` can end in a partial record. The reader must ignore an unterminated final line.
7. **Pruning races.** Concurrent runs can prune each other's history (`src/run/adapters/run-history.ts:20-52`). Pre-existing; the browser should tolerate deleted runs.
8. **Bundle and packaging.** HTML imports in the CLI bundle emit sibling files and resolve relative to the working directory (verified). Avoid them. `dist/ui` must be in the package allowlist.
9. **Architecture gap for `.tsx`.** Not scanned by the architecture test or `tsconfig.json` (section 7).
10. **Complexity limit.** Biome enforces cognitive complexity of 12 (AGENTS.md). React components with many state branches will need splitting. Not measured.
11. **Upstream churn.** assistant-ui is 0.x; AI Elements `main` pins `ai` 6 while `ai` 7 is current; AI Elements' registry package is the CLI, so components are copied by hand. Pin the copied components and record their source commit.
12. **Bun version.** Engines is `>=1.3.0`; the scratch tests ran on 1.3.14. Routes with fetch fallback needed 1.2.3 (doc). Test on the oldest supported Bun in CI before relying on SSE timeouts.
13. **Tailwind under `Bun.build`.** Not verified (section 6.3).
14. **AI Elements against `ai` 7 and React 19.3.** Only the message types were checked. Compile the copied components in a spike.
15. **Bundle size.** The React prototype was 0.43 MB minified. The UI ships in the npm tarball, so measure after the real components are added.

## 9. Decisions and open questions

### 9.1 Decisions (2026-10-13)

1. **The web UI replaces the terminal UI.** The OpenTUI adapter and the terminal-first CLI surface are dropped. The CLI keeps only what cannot move into the browser.
2. **Entry point.** `ralphie run` starts the local server and prints its URL. `ralphie run --open` also opens it in the default browser.
3. **Bundle shape: `dist/ui/` as a companion directory.** This is the option that works best with `bunx`. `bunx` runs the package's `bin` from its installed package directory, so every file listed in `package.json` `files` sits next to `dist/ralphie.js`. The static handler in 6.1 step 2 resolves `dist/ui/` from `import.meta.dir`, and it already served correctly when run from another working directory. Embedding would also run under `bunx`. It is rejected because Monaco (chosen for the config editor, see `ralphie-config-editor.md`) loads separate worker scripts, which a single inlined HTML file would have to turn into blob URLs, and because embedding is untested end to end (6.2). Steps: add `dist/ui` to `files` and to the allowlist in `scripts/package-smoke.ts`. Then confirm with a packed tarball run through `bunx` from an unrelated directory.
4. **Add `role` and `issue` to `SessionEventContext`.** This fixes reviewer attribution and the session-to-issue join. It changes the output shape, so it needs a CHANGELOG entry.
5. **`ralphie run` starts only the server.** Adding repositories, starting runs, pausing and stopping all happen in the UI. Starting a run becomes a UI control action, a new mutation boundary to document in `docs/safety.md`.
6. **Ralphie tracks repositories and can run several in parallel.** It stores repositories, their config and similar details from now on. Today it has no persistent store besides the config file and run history, and one process runs one queue. Parallel runs need per-repository workspaces, run histories and controls.
7. **Output.** The event log and transcripts are still written to run history on disk as today. A CLI flag makes Ralphie also print JSON Lines to stdout, for scripts and CI. The plain-text adapter is dropped with the TUI.

8. **Where repositories and settings live.** The config file keeps the general settings. A new `repos/` folder under the config directory holds one YAML file per configured repository. Each file contains that repository's settings, including its harness, model, effort and safety (approval) settings. This replaces the `repos` key in the main config file. The config editor (`ralphie-config-editor.md`) edits both kinds of file.
9. **Parallel runs.** Runs don't share a workspace folder. The user sets concurrency globally and per repository.
10. **Run-history retention.** Ralphie no longer always prunes run history to the last 20 runs. The user can clean up past runs by hand, or turn on an auto-cleanup mode that works per repository. Auto-cleanup keeps `<concurrency> + <last N>` runs per repository, with N defaulting to 20, so runs still in progress are never pruned.

11. **Pull request workflow.** Ralphie moves from pushing directly to the configured branch to opening pull requests. Reviews and the fixes that address them are then recorded on GitHub. Merge conflicts between issues that run in parallel in one repository are resolved in the pull request. This changes the delivery contract in `docs/workflows.md` and `docs/safety.md`, and probably needs an ADR.
12. **Hard cut for the `repos` key.** There is no migration and no backwards compatibility. The strict config schema already rejects keys it doesn't know.
13. **Auto-cleanup is on by default** for every repository.

### 9.2 Open questions

1. **Starting paused.** The TUI starts paused (`src/progress/adapters/tui.ts:199`). Should the web view start paused too?
2. **Token streaming.** Should Claude Code partial messages be enabled to get real deltas? It is a harness adapter change with a contract test.
3. **Copy-in policy.** Accept copied AI Elements components (pinned, owned in repo) or write a hand-rolled transcript renderer on shadcn primitives (zero dependency, more code)?
4. **Where the UI code lives.** `web/` at the repo root (recommended) or `src/web/` with `.tsx` added to the architecture scan?
5. **Verify before committing to the stack (later, during planning):** a spike that compiles the chosen AI Elements components against React 19.3 and `ai` 7, and that wires Tailwind into `Bun.build`. Both are unverified here.

## 10. Sources and method

Primary sources read on 2026-10-13. Registry facts from `https://registry.npmjs.org/<package>`; upstream source from `raw.githubusercontent.com` and `api.github.com`.

- AI SDK stream protocol: https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol
- AI SDK tool approval: https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling
- `ai@7.0.138` (published 2026-10-12): type definitions in `dist/index.d.ts` (chunk and part names checked; scratch tarball, deleted)
- `@ai-sdk/react@4.0.141` (2026-10-12): depends on `ai` 7.0.138
- AI Elements: https://raw.githubusercontent.com/vercel/ai-elements/main/packages/elements/src/tool.tsx, `conversation.tsx`, `message.tsx`, `reasoning.tsx`, `confirmation.tsx`; https://raw.githubusercontent.com/vercel/ai-elements/main/packages/elements/package.json; `ai-elements` 1.9.0 npm (2026-03-12, CLI; description "a custom registry built on top of shadcn/ui"); GitHub repo pushed 2026-09-01; LICENSE file Apache-2.0 (GitHub API reports NOASSERTION)
- assistant-ui: https://www.assistant-ui.com/docs/runtimes/custom/external-store; https://www.assistant-ui.com/docs/tools/tool-ui; https://www.assistant-ui.com/docs/tools/multi-agent; https://www.assistant-ui.com/elements/shared-conversation; `@assistant-ui/react` 0.15.28 (2026-10-12, MIT)
- CopilotKit: https://docs.copilotkit.ai/reference/hooks/useHumanInTheLoop; https://docs.copilotkit.ai/claude-sdk-typescript/backend/self-managed-agents; `@copilotkit/react-core` 1.79.0 (2026-10-12, MIT)
- AG-UI: https://docs.ag-ui.com/concepts/events; `@ag-ui/core` 1.0.2 and `@ag-ui/client` 1.0.2 (2026-10-05, MIT), published `dist` checked for `EventType` enum and SSE
- Bun: https://bun.com/docs/bundler/html-static; https://bun.com/docs/runtime/http/server; Bun 1.4.3 latest (2026-10-10); scratch tests used Bun 1.3.14
- Packages: `react` and `react-dom` 19.3.0 (2026-09-09, MIT); `shadcn` 4.21.4 (2026-10-07, MIT); `@tanstack/react-virtual` 3.14.17 and `@tanstack/react-table` 9.3.1 (2026-10-12, MIT); `streamdown` 2.7.0 (2026-09-30, Apache-2.0)

Method limits:

- No live Ralphie run was started (AGENTS.md and the user's memory note forbid live runs without asking). The TUI defect in section 2.3 is from code reading.
- Scratch prototypes ran under `/tmp` and were deleted. Nothing in the repo was modified except this file. The untracked `ralphie-web-ui-shell.md` and `ralphie-config-editor.md` were not edited.
- AI Elements and assistant-ui behaviour was read from upstream source and docs; components were not rendered in a browser.
- The browser was not used; no screenshots were taken.
