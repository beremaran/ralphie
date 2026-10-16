# Harness partial-output streaming in headless mode

> **Historical, pre-1.0 research.** This file records the state of the code when
> it was written; the terminal UI it mentions is history. Whole blocks remain
> the persisted shape; see `docs/operations-and-recovery.md` for the built 1.0
> output contract.

Research date: 2026-10-13. Issue: beremaran/ralphie#792. Scope: which harness CLIs stream token-level or partial-message output in headless mode, what those events look like, and how `SessionEvent` and `tests/contracts/harness-adapter.contract.ts` could carry deltas without changing the persisted record shape. Ralphie code facts are cited as `path:line`. Harness facts are cited to the locally installed binary's `--help`, to docs shipped in the installed package, or to a named URL. No live session was started; no prompt was sent to any model.

## Short answer

Three of four harnesses can stream partial output in headless mode, but only one needs a flag. Claude Code needs `--include-partial-messages` with `--output-format stream-json`. Pi already emits `message_update` deltas in `--mode json`, with no flag. Codex `exec --json` emits whole items only, as far as the shipped binary and public docs show. OpenCode's wire format for `run --format json` is unverified for deltas. Ralphie's adapters currently ignore all partial events, so the live view is block-level. The proposed fix is a new, transient `assistant_delta` session event that feeds live views only. The persisted record stays the existing final `assistant_text` block with `done: true`.

## Per harness

### Claude Code

- **Partial output in headless mode: yes, behind a flag.** `claude --help` (local binary 2.1.296): `--include-partial-messages  Include partial message chunks as they arrive (only works with --print and --output-format=stream-json)`. Source: `claude --help` output on the installed binary.
- **Flag Ralphie does not pass today.** `src/harness/adapters/claude-code.ts:42-61` builds `-p --output-format stream-json --verbose ...` with no partial flag.
- **Event shape.** The Agent SDK docs describe the wrapper: partial messages arrive as `stream_event` messages whose `event` field holds the raw Claude API streaming event. Text arrives as `content_block_delta` with `delta.type === "text_delta"` and a `text` field. Thinking arrives as `thinking_delta`. Tool input arrives as `input_json_delta` with `partial_json`. Source: https://code.claude.com/docs/en/agent-sdk/streaming-output (fetched 2026-10-13).
- **Sample, quoted from the SDK example's accessor paths** (the envelope's other fields such as `session_id` and `uuid` are not confirmed on the CLI wire; see open questions):

  ```json
  {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}
  ```

  The `index` field on `content_block_delta` comes from the Anthropic streaming API, not from the Claude Code page. Treat it as unverified here.
- **Ordering.** Per the same page, a whole `assistant` message still arrives for each completed content block, after that block's deltas and before its `content_block_stop`. Consumers must not render both. Usage is still reported once, from `result` (`src/harness/adapters/claude-code-stream.ts:81-83`, `:131-136`).
- **Ralphie reader today.** `makeClaudeStreamReader.feed` handles only `system`, `assistant`, `user`, and `result` (`src/harness/adapters/claude-code-stream.ts:138-148`). A `stream_event` line is silently dropped, so enabling the flag alone would not break parsing. It would still need a new branch to surface deltas.
- **Structured output caveat.** With `--json-schema`, the result arrives as a tool call. Its JSON streams as `input_json_delta` and is not validated until the final `structured_output` (SDK docs, "Known limitations"). Those deltas must never be shown as assistant text.

### Codex

- **Partial output in `codex exec`: not as far as the sources show.** `codex exec --help` lists `--json  Print events to stdout as JSONL` and no delta option (local binary 0.162.1, `codex exec --help`).
- **Event shape in exec.** The public non-interactive docs show `thread.started`, `turn.started`, `item.started`, `item.completed`, `turn.completed`, and `turn.failed`. The `item.completed` sample is an `agent_message` with the full `text` (https://learn.chatgpt.com/docs/non-interactive-mode, fetched 2026-10-13; the page redirects from developers.openai.com/codex/noninteractive).
- **Vendor source for the exec event enum.** The `ThreadEvent` enum in `codex-rs/exec/src/exec_events.rs` has `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.started`, `item.updated`, `item.completed`, and `error`. None carries a delta field. Each item event holds a whole `ThreadItem`, and `AgentMessageItem` holds one `text` string (https://raw.githubusercontent.com/openai/codex/main/codex-rs/exec/src/exec_events.rs, read via WebFetch, 2026-10-13). The file does not say whether an `item.updated` text is cumulative or a replacement.
- **Ralphie reader today.** `src/harness/adapters/codex-stream.ts:84-93` emits one `assistant_text` with `done: true` per completed item. It has no handler for `item.updated`, so that event is ignored (`:103-117`).
- **App server.** The binary contains `item/agentMessage/delta` and `item/reasoning/textDelta` strings, and `codex app-server` is marked experimental in `codex --help`. That is a separate JSON-RPC transport, not `exec --json`. I did not verify its payload. Using it would be a new adapter, outside this issue.

### pi

- **Partial output in `--mode json`: yes, with no extra flag.** The installed package ships `docs/json.md`, which says `message_update` carries `assistantMessageEvent` with a `text_delta` (`contentIndex`, `delta`), and that `message_end` is "the authoritative final message" (`/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/docs/json.md`, pi 1.0.2).
- **Code check.** `dist/modes/print-mode.js:85-86` writes every session event in JSON mode through `toJsonEvent`, and `dist/modes/json-event.js` passes `message_update` through with `partial` stripped. So the deltas do reach stdout.
- **Sample, quoted from `docs/json.md`:**

  ```json
  {"type":"message_update","usage":{"input":100,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":101,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello "}}
  ```

  The same page lists `thinking_delta` and `toolcall_delta`, and says to replace reconstructed content with `text_end`, `thinking_end`, or `message_end`.
- **Ralphie reader today.** `src/harness/adapters/pi-cli-stream.ts:113-121` handles `session`, `tool_execution_end`, and `message_end` only. `message_update` is ignored. The adapter's comment at `:40-45` says each message "arrives whole at `message_end`", which holds for the current reader but is not true of the wire.
- **Not run live.** The stream format above comes from the shipped docs and the transform code, not from a recorded session.

### OpenCode

- **Partial output: unverified.** `opencode run --help` (v2.0.24) lists `--format choice  Output format (choices: default, json)` and `--thinking  Show thinking blocks`. It says nothing about deltas. The public CLI docs (https://opencode.ai/docs/cli/) describe `json` only as "raw JSON events" and name no event types.
- **Binary evidence.** The bundled binary includes `message.part.delta` and `message.part.updated` in its event list, and a `text/event-stream` server endpoint. That suggests deltas exist on the server bus. The run command appears to consume that bus, but I could not confirm that its JSON output forwards `message.part.delta` events.
- **Ralphie reader today.** `src/harness/adapters/opencode-stream.ts` handles `step_start`, `text`, `reasoning`, `tool_use`, `step_finish`, and `error`. Each `text` or `reasoning` part is emitted once with `done: true` (`onText`). Unknown types are ignored, so any delta lines would be dropped today.
- **Status.** The adapter is unverified against a live model (`src/harness/ports.ts`, `UNVERIFIED_HARNESSES`). Treat OpenCode as out of scope until a recorded stream exists.

### Summary table

| Harness | Headless partial output | Switch | Delta event | Ralphie reads it today |
|---|---|---|---|---|
| Claude Code | Yes | `--include-partial-messages` with `stream-json` | `stream_event` / `content_block_delta` / `text_delta` | No |
| Codex | No in `exec --json` (whole items) | none | none in exec; `item/agentMessage/delta` in app server (unverified) | No |
| pi | Yes | none (`--mode json` already on) | `message_update` / `text_delta` | No |
| OpenCode | Unverified | none documented | `message.part.delta` on server bus; run output unknown | No |

## Carrying deltas without breaking the persisted shape

### Constraints from the code

- The persisted record is `SessionEventRecord` (`src/run/ports.ts:11-18`), written by `withSessionLog` for every event (`src/progress/adapters/coordinator.ts:84-94`) and documented as the `session_event` line (`docs/operations-and-recovery.md:79-83`). Any new event type that reaches `eventLog.appendSessionEvent` changes `events.jsonl` and `--output json`.
- `AssistantText` already defines fragment semantics: fragments of one kind concatenate until `done: true`, and "`text` is never the accumulated block" (`src/harness/ports.ts`, the `AssistantText` comment). So the port can already express streamed text, but a streamed run would persist every fragment.
- The contract compares the full event list with `toEqual` (`tests/contracts/harness-adapter.contract.ts:304-314`). Any new event emitted during a reply shows up there.

### Option A (recommended): transient `assistant_delta`

Add one event kind to `SessionEvent` that is never persisted:

```ts
/**
 * A fragment of a text or thinking block that is still being generated.
 * Live views may show it; it is never persisted and never counts as output.
 * The block's `assistant_text` with `done: true` follows and is authoritative.
 */
type AssistantDelta = {
    readonly type: "assistant_delta";
    readonly kind: "text" | "thinking";
    readonly text: string;
};
```

Rules:

1. **Authority.** Every streamed block still ends with the existing `assistant_text` with `done: true` and the full block text. Only that event is persisted and only that event feeds `TurnOutcome.text`. Deltas are advisory and must concatenate to the closing block's text.
2. **Persistence filter.** `withSessionLog` (`src/progress/adapters/coordinator.ts:84-94`) skips `assistant_delta` before `appendSessionEvent`. `sessionEventRecord` is never called for it, so `events.jsonl` and `--output json` keep their current shape. No `RUN_STATE_VERSION` bump and no CHANGELOG output-shape entry is needed. The CHANGELOG would only note the new live behavior.
3. **Live views.** The interactive TUI renders deltas into the open block and replaces them when `done: true` arrives. The plain transcript ignores deltas, because it is append-only (`src/progress/adapters/plain-transcript.ts`).
4. **Adapters.** Claude Code maps `text_delta` and `thinking_delta` only. It drops `input_json_delta`, so structured-output JSON never shows as text. Pi maps `text_delta` and `thinking_delta` from `message_update`. Codex and OpenCode emit no deltas until verified.
5. **Harness service.** `harness-service.ts:238-247` already forwards every event through `emit`. No change is needed there beyond the type.

### Option B: reuse fragments with `done: false`

Stream deltas as `assistant_text` with `done: false` and close with an empty `done: true` fragment. The port already allows this. It needs no new type, but every fragment is persisted, so `events.jsonl` grows roughly with the token count, and the transcript replay changes. I do not recommend it unless persisted fragments are wanted.

### Contract changes (`tests/contracts/harness-adapter.contract.ts`)

- Filter deltas before the existing exact-match checks: `events.filter((e) => e.type !== "assistant_delta")` at `:314`, `:323`, and the usage test at `:340`. Non-streaming fixtures are unaffected.
- Add an optional fixture, `streams.streamed?`, with a recorded stream, the expected persisted events, and the expected deltas per block.
- Add three behavioral tests for every adapter that declares streaming: (a) persisted events equal the expected list; (b) for each block, concatenated deltas equal the closing block's text; (c) every block that had deltas ends with a `done: true` event of the same kind.
- Keep the existing "ignores output lines that are not events" test (`:432-441`). It guards against a malformed `stream_event` crashing the reader.
- Per `AGENTS.md`, the new event kind must pass through `makeProgressCoordinator` and the plain and JSON adapters. The event-log contract (`tests/contracts/event-log.contract.ts`) should gain a case that an `assistant_delta` is not written.

### Minimal first step

Enable `--include-partial-messages` for Claude Code, add the `stream_event` branch to `claude-code-stream.ts`, add the `assistant_delta` type, filter it in `withSessionLog`, and add the three contract tests against a recorded stream. Pi can follow with a `message_update` branch. Codex and OpenCode stay block-level until a recorded stream proves deltas.

## Open questions and unverified claims

- **Claude envelope.** The SDK docs confirm `stream_event` with an `event` field. The CLI wire's other fields (`session_id`, `uuid`, `parent_tool_use_id`) and the `index` field are not confirmed here. Confirm from one recorded stream, which needs a live session the user must approve.
- **Claude thinking deltas.** Whether `thinking_delta` appears in headless runs at the configured effort is unverified.
- **Codex `item.updated`.** The enum exists, but whether its `text` is cumulative or a replacement is unverified. Ralphie ignores it today.
- **Codex app server.** The `item/agentMessage/delta` payload is unverified, and the transport differs from `exec`.
- **OpenCode run output.** Whether `opencode run --format json` forwards `message.part.delta` is unverified. The docs do not name its event types.
- **Pi.** The message_update format comes from shipped docs and transform code, not from a recorded run. The `text_end` replacement rule is documented, not tested.
- **Not checked.** No recorded fixtures were captured, and no session was started. Nothing here changes the code.
