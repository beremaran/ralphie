# AI web UI frameworks for Ralphie: survey

Research date: 2026-10-13. Scope: React-first, provider-agnostic, open-source, self-hostable libraries for Claude.ai / ChatGPT / Codex-style interaction patterns. Vendor coupling is flagged explicitly.

Method: package versions and publish dates come from the npm registry (`https://registry.npmjs.org/<pkg>`); repo activity, license, and stars come from the GitHub API (`https://api.github.com/repos/<owner>/<repo>`); behavior comes from official docs and source. Where a doc page returned 404 or did not state a fact, the table marks it as unverified rather than guessing.

## Summary

Ralphie does not need a chatbot. Its session events are a monitoring stream: several concurrent sessions, each with streamed assistant text or thinking, paired tool calls and results, errors, and usage. The UI also needs a per-issue sidebar and pause/stop controls. The Ralphie event shape is defined in `/Users/beremaran/projects/ralphie/src/harness/ports.ts`: `session_started`, `session_finished`, `assistant_text` (kind `text` or `thinking`, with a `done` flag that closes the block), `tool_call` and `tool_result` (paired by `callId`), `error`, and `usage`. It has no approval events, and harness-side approvals are not surfaced. The mapping to a web UI is therefore straightforward for transcripts, reasoning, and tool calls, and it requires custom work for multi-session dashboards and approvals.

Two decoupling options are credible and provider-neutral:

- **AI SDK UI message stream protocol** (Apache-2.0). Documented as usable from non-AI-SDK servers, with a required `x-vercel-ai-ui-message-stream: v1` header and a custom `ChatTransport` hook. Ralphie's server would translate `SessionEvent` into these chunks. Source: https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol and https://ai-sdk.dev/docs/ai-sdk-ui/transport
- **AG-UI protocol** (MIT). An event protocol with text, tool-call, reasoning, state, and activity events, and an `AbstractAgent.run()` extension point for any backend. Source: https://docs.ag-ui.com/concepts/events and https://docs.ag-ui.com/concepts/architecture

## Recommendation (top 3)

1. **assistant-ui (MIT) as the React UI layer, fed by a custom runtime.** It has the most complete set of chat-specific primitives in this survey that are open source and provider-agnostic: branching, editing, regeneration, thread management, tool UIs, attachments, and reasoning display. Its runtimes accept a custom backend (`LocalRuntime` with a `ChatModelAdapter`, `ExternalStoreRuntime` for an app-owned message store, and `DataStream` and `AssistantTransport` for specific wire protocols). An AG-UI runtime (`@assistant-ui/react-ag-ui`) also exists. Fit: good for transcripts and branching. Its multi-session dashboard and sidebar would still be Ralphie's own code, and the `ExternalStoreRuntime` path matches that model best. Caveat: I could not verify its human-approval API (the tool-UI guide 404'd), so approval support is unverified. Sources: https://www.assistant-ui.com/docs/runtimes/custom/overview.md, https://www.assistant-ui.com/docs/runtimes/ag-ui/overview.md, https://github.com/assistant-ui/assistant-ui

2. **Vercel AI SDK UI (`ai` + `@ai-sdk/react`, Apache-2.0) with AI Elements (copied into the repo via shadcn, Apache-2.0), Streamdown for markdown, and `@pierre/diffs` for diffs.** This is the most protocol-first option: the stream protocol is documented for non-AI-SDK servers, and `useChat` accepts a custom transport. AI Elements has the components Ralphie needs most: `Reasoning` (auto-opens while streaming), `Tool` (typed on AI SDK tool parts, with input, output, and error states), `Confirmation` (approval UI), `Artifact`, `CodeBlock` (Shiki), `Attachments`, and `PromptInput`. Caveats: `useChat` does not document built-in branching or editing; AI Elements has no diff component; and AI Elements pins `ai` `^6.0.105` while npm's latest `ai` is 7.0.138, so compatibility needs checking. Sources: https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage, https://elements.ai-sdk.dev/components/reasoning, https://elements.ai-sdk.dev/components/tool, https://elements.ai-sdk.dev/components/confirmation, https://github.com/vercel/ai-elements (package.json), https://github.com/pierrecomputer/pierre

3. **AG-UI as the wire contract, regardless of frontend library.** Ralphie's server would emit AG-UI events from `SessionEvent` (`TEXT_MESSAGE_*`, `REASONING_*`, `TOOL_CALL_*`, `STATE_*`, `ACTIVITY_*`, `CUSTOM`). AG-UI is MIT, has a client SDK (`@ag-ui/client`), and is adopted by CopilotKit and assistant-ui. The main risk is spec churn; `@ag-ui/client` is at 1.0.2 (2026-10-05). Caveat: the events page does not describe transports. The architecture page says AG-UI "supports various transport mechanisms including Server-Sent Events (SSE), webhooks, WebSockets, and more", and the `HttpAgent` client lists HTTP SSE and an HTTP binary protocol. Sources: https://docs.ag-ui.com/concepts/events, https://docs.ag-ui.com/concepts/architecture

Not recommended for this use case: **OpenAI ChatKit** (vendor-coupled), **CopilotKit as a full stack** (useful, but its advanced features are tied to an optional hosted platform and its AG-UI human-in-the-loop story is unverified), **NLUX** (MPL-2.0 with AI-training and code-translation restrictions, and stale), and **LangChain agent-chat-ui** (LangGraph-only).

## Comparison table

Dates are the latest npm publish or repo push, as of 2026-10-13. "Headless/styled" describes the distribution model. "Coupling" is the backend or hosting dependency documented in primary sources.

| Library | License (verified) | React | Headless vs styled | Backend coupling | Custom transport / BYO stream | Key patterns covered (documented) | Maintenance (latest npm / repo push) |
|---|---|---|---|---|---|---|---|
| assistant-ui (`@assistant-ui/react` 0.15.28) | MIT | Yes (peer React 18/19) | Styled primitives, composable | None required; hosted "Assistant Cloud" optional for thread storage | Yes: LocalRuntime adapter, ExternalStore, DataStream, AssistantTransport, AG-UI runtime | Streaming, branching, editing, regeneration, threads (via adapters), tool UIs, attachments, reasoning (AG-UI `showThinking`) | 2026-10-12 / 2026-10-12, ~12.5k stars |
| Vercel AI SDK UI (`ai` 7.0.138, `@ai-sdk/react` 4.0.141) | Apache-2.0 | Yes (peer React 18/19) | Hooks (headless) | None; many model providers, Vercel AI Gateway optional | Yes: `ChatTransport` (`sendMessages`), UI message stream protocol | Streaming, tool parts with states, tool approval, reasoning and data parts, file parts, source parts. No documented branching | 2026-10-12 / 2026-10-12, ~27k stars |
| AI Elements (`vercel/ai-elements`) | Apache-2.0 (LICENSE file) | Yes (Next.js and shadcn) | Copied source via shadcn registry (styled) | Built on AI SDK types; not a runtime dependency | Via AI SDK | Reasoning, tool, confirmation, artifact, code-block, attachments, prompt-input, conversation, checkpoint, plan, queue, task, sources, canvas, web-preview | 2026-09-01 / ~2.5k stars |
| Streamdown (`streamdown` 2.7.0) | Apache-2.0 | Yes | Styled markdown renderer | None | N/A (renders markdown strings) | Streaming markdown with unterminated-block handling, Shiki code (plugin), Mermaid, KaTeX | 2026-09-30 / 2026-10-12, ~5.7k stars |
| CopilotKit (`@copilotkit/react-core` 1.79.0) | MIT | Yes (peer React 18/19) | Styled plus hooks | Optional hosted "CopilotKit Intelligence"; self-hostable per README | Yes: AG-UI agents, custom runtime | Generative UI, frontend tools, `useAgent` on AG-UI, human-in-the-loop (`useHumanInTheLoop`, `useInterrupt`) | 2026-10-12 / 2026-10-12, ~38k stars |
| AG-UI protocol (`@ag-ui/client` 1.0.2) | MIT | Client SDK is framework-agnostic | Protocol | None | Yes, by design (`AbstractAgent.run()`) | Event types for text, reasoning, tools, state, activity, custom | 2026-10-05 / 2026-10-12, ~16.5k stars |
| LlamaIndex chat-ui (`@llamaindex/chat-ui` 0.6.1) | MIT | Yes (peer React 18/19) | Shadcn-style, Tailwind | Documented with Vercel AI SDK `useChat` | Via AI SDK `useChat` | Message bubbles, input, custom widgets for artifacts or tool output, code and LaTeX | 2025-08-28 / 2025-12-16 (stale) |
| NLUX (`@nlux/react` 2.17.1) | MPL-2.0 per npm; repo LICENSE adds AI-training and code-translation prohibitions | Yes (peer React 18) | Styled | Adapter-based; no hosted requirement seen | Custom adapters, stream adapter | Markdown streaming; tool calls, file uploads, reasoning not built (roadmap) | 2024-08-15 npm / 2025-11-25 repo (stale) |
| Chatscope chat-ui-kit-react (2.1.1) | MIT | Yes (peer React 16–19) | Styled components | None | N/A (generic chat, not AI-specific) | Generic chat layout; no AI-specific patterns found in README | 2025-05-15 / 2025-05-15 (stale) |
| prompt-kit | MIT | Yes (shadcn/Tailwind) | Copy-in shadcn components | None | N/A (UI only) | Chat container, prompt input, message, markdown, code block, reasoning, tool, chain-of-thought, steps, response stream, source, feedback bar | No npm package found; repo push 2026-09-28, ~3.1k stars |
| LangChain `@langchain/react` (`useStream`) and agent-chat-ui | MIT | Yes (peer React 18/19) | Hooks; agent-chat-ui is a Next.js app | Tied to LangGraph server API (`apiUrl`, `assistantId`) | No; LangGraph-only documented | Streaming, tool calls, interrupts (approve/reject/edit), branching, reasoning | 2026-10-07 npm / 2026-10-12 repo |
| OpenAI ChatKit (`@openai/chatkit-react` 1.6.1; `openai/chatkit-js`) | MIT (npm); Apache-2.0 (repo) | Yes (React bindings) | Hosted web component | High: OpenAI-hosted web component and session API; custom server path still uses ChatKit protocol | Partial: custom `apiURL` implementing the ChatKit server protocol | Chat with widgets; streaming; the rest depends on the server | 2026-07-31 / 2026-07-31 |
| deep-chat (`deep-chat-react` 2.5.1) | MIT | Yes (wrapper; core is web component) | Styled, customizable | None; "connect to any API" | Yes: custom APIs, readable streams | Markdown, files, speech, streaming, custom elements. Tool calls, reasoning, branching not evidenced in README | 2026-08-27 npm / 2026-10-12 repo, ~3.7k stars |
| MCP-UI (`@mcp-ui/client` 7.1.1) | Apache-2.0 | Yes (peer React 18/19) | Client SDK for UI resources served by MCP servers | None (MCP) | Protocol-level | Embedded UI resources from MCP tools | 2026-05-09 npm / 2026-09-16 repo |
| MCP Apps (`modelcontextprotocol/ext-apps`) | Apache-2.0 (README badge; GitHub reports NOASSERTION) | Client-agnostic SDK | Protocol and SDK | None (MCP) | Protocol-level | Interactive UIs for MCP tools rendered in chat clients | 2026-09-25 repo |
| `@pierre/diffs` 1.5.2 | Apache-2.0 | Yes (peer React 18/19) | Styled diff and file renderer (React and vanilla) | None | N/A | Diff rendering on Shiki, virtualization, multi-file CodeView | 2026-10-05 npm / 2026-10-11 repo |

## Per-library notes

### assistant-ui

- **What it is.** An open-source TypeScript/React library for chat UI. Its README calls it "the frontend library for AI agents." Source: https://github.com/assistant-ui/assistant-ui
- **Version and maintenance.** `@assistant-ui/react` 0.15.28, published 2026-10-12, MIT. Repo pushed 2026-10-12. Peer deps are React 18 or 19. Source: https://registry.npmjs.org/@assistant-ui%2Freact
- **Backend integration.** The docs describe `LocalRuntime` with a single `ChatModelAdapter` (`async *run` for streaming), where "Branching, editing, regeneration, multi-thread, and adapter slots all work without extra code." `ExternalStoreRuntime` suits apps that already hold message state, and it is used with Redux, Zustand, or TanStack Query. `DataStream` is for backends that emit the standard message-part protocol. `AssistantTransport` is for backends that stream full agent-state snapshots. Source: https://www.assistant-ui.com/docs/runtimes/custom/overview.md
- **Persistence.** Local state is in memory by default. Multi-thread storage points to Assistant Cloud or a custom thread-list adapter via `useRemoteThreadListRuntime`. Source: https://www.assistant-ui.com/docs/runtimes/custom/overview.md (via search summary; verify on the current page)
- **AG-UI.** `@assistant-ui/react-ag-ui` is a runtime adapter that "lets your frontend speak to any AG-UI-compliant agent server." It sits on `ExternalStoreRuntime` and parses TEXT_MESSAGE_*, TOOL_CALL_*, and STATE_SNAPSHOT events. A `showThinking` option defaults to `true`. Source: https://www.assistant-ui.com/docs/runtimes/ag-ui/overview.md
- **Approvals.** Unverified. The tool-UI guide returned 404. The README describes a demo with "an approval card that the user allows," but that is a demo caption, not an API.
- **Ralphie fit.** Strong for transcripts, reasoning, tool calls, branching, and attachments. The sidebar, multi-session dashboard, and pause/stop controls are Ralphie-owned code.

### Vercel AI SDK UI (`ai`, `@ai-sdk/react`)

- **Licensing and versions.** Apache-2.0 (LICENSE file in `vercel/ai`). `ai` 7.0.138 and `@ai-sdk/react` 4.0.141, both published 2026-10-12. Peer deps: `zod` for `ai`; React 18 or 19 for `@ai-sdk/react`. Sources: https://registry.npmjs.org/ai, https://registry.npmjs.org/@ai-sdk%2Freact, https://api.github.com/repos/vercel/ai/license
- **Wire protocol.** The UI message stream protocol includes `start`, `finish`, `text-start/delta/end`, `reasoning-start/delta/end`, `tool-input-start/delta/available`, `tool-output-available`, `tool-output-denied`, `tool-approval-request`, `tool-approval-response`, `source-url`, `source-document`, `file`, `custom`, and `data-*` parts. The page states the protocol "can be used... to provide compatible API endpoints that are implemented in a different language such as Python," and custom backends need the `x-vercel-ai-ui-message-stream: v1` header. Source: https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol
- **Custom transport.** A `ChatTransport` interface exists. The docs name `sendMessages` as the method to implement and describe `reconnectToStream` for direct-agent cases. They say the transport system enables "integration with any backend protocol or service." The full interface definition was not shown on the page. Source: https://ai-sdk.dev/docs/ai-sdk-ui/transport
- **Tool parts and approvals.** Tool parts move through `input-streaming`, `input-available`, `approval-requested`, `approval-responded`, `output-available`, `output-error`, and `output-denied`. The page says approval is enabled with `toolApproval` on `streamText`, that `needsApproval` is deprecated, and that the UI responds with `addToolApprovalResponse({ id, approved })`. Source: https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage
- **Branching.** The page does not say whether `useChat` supports branching or editing. It names `sendMessage`, `addToolOutput`, `addToolApprovalResponse`, and `sendAutomaticallyWhen`, and it does not mention `regenerate` or `setMessages`. Treat branching as not built in.
- **Ralphie fit.** Good for a server that already produces typed events. A translator from `SessionEvent` to UI message stream chunks is small. Note that the AI SDK's approval flow is for tools the AI SDK itself runs, not for Ralphie's harness approvals, which are not in the event shape.

### AI Elements

- **Form and license.** A component library built on shadcn/ui that you copy into your repo, not an npm dependency. The repo LICENSE file is Apache-2.0. The `elements` package is `private`, with dependencies on `ai` `^6.0.105`, `shiki` 3.22.0, `streamdown` `^2.4.0`, and `use-stick-to-bottom`. Sources: https://github.com/vercel/ai-elements (README, LICENSE), https://api.github.com/repos/vercel/ai-elements/contents/packages/elements/package.json
- **Relevant components.**
  - `Reasoning` is collapsible (shadcn Collapsible) and "Automatically opens when streaming content and closes when finished" via `isStreaming`. Source: https://elements.ai-sdk.dev/components/reasoning
  - `Tool` is a collapsible wrapper typed on `ToolUIPart`, with states mapped to Pending, Running, Completed, and Error. Completed tools open by default. Source: https://elements.ai-sdk.dev/components/tool
  - `Confirmation` renders the `approval-requested` state with Approve and Reject buttons, and calls `addToolApprovalResponse`. Source: https://elements.ai-sdk.dev/components/confirmation
  - `CodeBlock` uses Shiki, with line numbers, copy, and a filename header. It has no diff display. Source: https://elements.ai-sdk.dev/components/code-block
  - `Artifact` is a composable container with header, actions, close, and content. The docs do not say whether it is a side panel. Source: https://elements.ai-sdk.dev/components/artifact
  - `PromptInput` supports drag-and-drop attachments, `maxFiles`, `maxFileSize`, `accept`, and submit with text and files. It is not tied to the AI SDK, though the example uses `useChat`. Source: https://elements.ai-sdk.dev/components/prompt-input
  - Also present in the registry: `attachments`, `canvas`, `checkpoint`, `chain-of-thought`, `conversation`, `plan`, `queue`, `sources`, `task`, `web-preview`, `sandbox`, `terminal`, `file-tree`, `test-results`. Source: https://api.github.com/repos/vercel/ai-elements/contents/packages/elements/src
- **Gaps.** No diff component. The docs do not show a branching component (`checkpoint` is a different concept). Use `@pierre/diffs` for diffs.

### Streamdown

- **Licensing and maintenance.** Apache-2.0 (LICENSE file). `streamdown` 2.7.0, published 2026-09-30. Repo pushed 2026-10-12. Peer React 18 or 19. Sources: https://registry.npmjs.org/streamdown, https://github.com/vercel/streamdown
- **Fit.** A drop-in for `react-markdown` designed for streaming. It handles unterminated blocks ("Build with `remend`"), GFM, KaTeX math, Mermaid, Shiki code (via `@streamdown/code`), and `rehype-harden` for safe rendering. Source: https://github.com/vercel/streamdown
- **Plugins.** `@streamdown/code` (Shiki, dual light and dark themes), `@streamdown/math`, `@streamdown/mermaid`, `@streamdown/cjk`. Source: https://streamdown.ai/docs/plugins (via search; verify on the page)

### CopilotKit

- **Licensing and maintenance.** MIT (`https://github.com/CopilotKit/CopilotKit/blob/main/LICENSE` per README). `@copilotkit/react-core` 1.79.0, published 2026-10-12. Repo pushed 2026-10-12. Peers: React 18 or 19, zod `>=3.25`. Sources: https://registry.npmjs.org/@copilotkit%2Freact-core, https://github.com/CopilotKit/CopilotKit
- **Backend.** Agents can be "any AG-UI-compatible backend," including LangGraph, Mastra, CrewAI, and Pydantic AI. The README says self-hosting is available: "The same platform inside your own Kubernetes cluster, VPC, or data boundary." The features Automatic Learning and Intelligence are tied to the hosted or enterprise platform. The self-hosting docs page returned 404; the link in the README points to `https://docs.copilotkit.ai/intelligence/self-hosting`. Source: https://github.com/CopilotKit/CopilotKit (README)
- **Human-in-the-loop.** `useHumanInTheLoop` (tool-based pause) and `useInterrupt` (graph-based pause, LangGraph). The docs say LangGraph (Python) does not support interrupts, and they do not say whether these work with a custom AG-UI agent. Source: https://docs.copilotkit.ai/langgraph/human-in-the-loop
- **Frontend tools.** `useFrontendTool` registers a browser-executed tool with an optional `render` component and Zod parameters. Source: https://docs.copilotkit.ai/reference/hooks/useFrontendTool
- **Ralphie fit.** Heavier than needed. Its value is the agent-to-UI stack, and Ralphie already has its own harness layer. Use AG-UI directly, or assistant-ui's AG-UI runtime, rather than CopilotKit's full stack.

### AG-UI protocol

- **Licensing and maintenance.** MIT. Repo pushed 2026-10-12, about 16.5k stars. `@ag-ui/client` 1.0.2, published 2026-10-05. Sources: https://api.github.com/repos/ag-ui-protocol/ag-ui, https://registry.npmjs.org/@ag-ui%2Fclient
- **Events.** Lifecycle (`RunStarted`, `RunFinished`, `RunError`, `StepStarted`, `StepFinished`), text messages (`TextMessageStart/Content/End/Chunk`), tool calls (`ToolCallStart/Args/End/Result/Chunk`), state (`StateSnapshot`, `StateDelta`, `MessagesSnapshot`), activity (`ActivitySnapshot`, `ActivityDelta`), reasoning (`ReasoningStart`, `ReasoningMessageStart/Content/End/Chunk`, `ReasoningEnd`, `ReasoningEncryptedValue`), `Custom`, and `Raw`. Subagent events exist. Source: https://docs.ag-ui.com/concepts/events
- **Transport.** "AG-UI doesn't mandate how events are delivered, supporting various transport mechanisms including Server-Sent Events (SSE), webhooks, WebSockets, and more." `HttpAgent` lists HTTP SSE and an HTTP binary protocol. A custom agent implements `run(input: RunAgentInput) -> Observable<BaseEvent>`. Source: https://docs.ag-ui.com/concepts/architecture
- **Ralphie fit.** Maps well from `SessionEvent`: `assistant_text` (kind `thinking`) to `REASONING_*`, `tool_call` and `tool_result` to `TOOL_CALL_*` (paired by `callId`), `session_*` to `RUN_*`, `error` to `RUN_ERROR`, and `usage` to `CUSTOM`. Session-level state (issue list, status) fits `STATE_DELTA`. Note: the events page does not mention `ACTIVITY_*` events in the way that matches Ralphie's session-level sidebar. Verify before adopting.

### LlamaIndex chat-ui

- **Licensing and maintenance.** MIT. `@llamaindex/chat-ui` 0.6.1, published 2025-08-28. Repo last pushed 2025-12-16. Treat as stale. Sources: https://registry.npmjs.org/@llamaindex%2Fchat-ui, https://github.com/run-llama/chat-ui
- **Scope.** Shadcn-style chat components with custom widgets for generated or retrieved documents. The README recommends wiring `ChatSection` to `useChat` from `vercel/ai`. Source: https://github.com/run-llama/chat-ui

### NLUX

- **Licensing (flag).** The npm package reports MPL-2.0. The repo's LICENSE file is titled "Mozilla Public License Version 2.0 With AI Training And Code Translation Restriction." Section 3.6 prohibits use "as a training dataset when developing, training, fine-tuning, improving, or testing artificial intelligence (AI) models," and section 3.7 prohibits use "as input for Code Translation tools." This is not a standard OSI-approved license, and that restriction is a material concern for an AI product. (Inference: an OSI-style reading would not classify this as open source; have counsel check before use.) Sources: https://github.com/nlkitai/nlux/blob/main/LICENSE, https://registry.npmjs.org/@nlux%2Freact
- **Maintenance.** `@nlux/react` 2.17.1 was published 2024-08-15. The repo was pushed 2025-11-25. Stale.
- **Features.** The docs list markdown streaming and adapters for any backend. Tool calls, file uploads, and function calling are on the roadmap, not built. Reasoning and branching are not mentioned. Source: https://docs.nlkit.com/nlux

### Chatscope chat-ui-kit-react

- **Licensing and maintenance.** MIT. `@chatscope/chat-ui-kit-react` 2.1.1, published 2025-05-15. Repo last pushed 2025-05-15. Stale. Peer React 16 through 19. Sources: https://registry.npmjs.org/@chatscope%2Fchat-ui-kit-react, https://github.com/chatscope/chat-ui-kit-react
- **Scope.** A general chat layout kit ("sticky scrollbars, contenteditable, responsiveness"). It is not AI-specific. The README does not show tool calls, reasoning, or streaming markdown. Use only for basic layout if the AI parts are built separately.

### prompt-kit

- **Licensing and form.** MIT. Repo pushed 2026-09-28, about 3.1k stars. Installed via the shadcn CLI (`npx shadcn@latest add prompt-kit/[component]`). No npm package was found. Sources: https://github.com/ibelick/prompt-kit, https://registry.npmjs.org/prompt-kit (404)
- **Components.** The repo's `components/prompt-kit` folder includes `chain-of-thought`, `chat-container`, `code-block`, `feedback-bar`, `file-upload`, `markdown`, `message`, `prompt-input`, `prompt-suggestion`, `reasoning`, `response-stream`, `scroll-button`, `source`, `steps`, `tool`, `thinking-bar`, and `text-shimmer`. Source: https://api.github.com/repos/ibelick/prompt-kit/contents/components/prompt-kit
- **Fit.** A good pure-UI source of copy-in components, similar in role to AI Elements, with no runtime dependency on a provider. Its tool and reasoning components are unverified at the behavior level.

### LangChain `useStream` and agent-chat-ui

- **Licensing and maintenance.** `@langchain/react` 1.2.3 and `@langchain/langgraph-sdk` 1.12.3, both MIT, published 2026-10-07. `langchain-ai/agent-chat-ui` MIT, pushed 2026-10-12, about 3.2k stars. Sources: https://registry.npmjs.org/@langchain%2Freact, https://github.com/langchain-ai/agent-chat-ui
- **Backend coupling.** High. Agent Chat UI is "a Next.js application which enables chatting with any LangGraph server with a `messages` key." `useStream` connects to a LangGraph API via `apiUrl` and `assistantId`. The docs do not address non-LangGraph backends. Sources: https://github.com/langchain-ai/agent-chat-ui, https://docs.langchain.com/oss/javascript/langchain/frontend/overview
- **Patterns.** Tool calls as UI cards with loading and error states, interrupts for approve, reject, and edit, branching (edit, regenerate, navigate branches), and reasoning in collapsible blocks. Source: https://docs.langchain.com/oss/javascript/langchain/frontend/overview
- **Ralphie fit.** Only if Ralphie's runtime were a LangGraph server. Otherwise use the patterns as reference.

### OpenAI ChatKit (lock-in counterexample)

- **Licensing and maintenance.** `@openai/chatkit-react` 1.6.1 and `@openai/chatkit` 1.9.0 are MIT, published 2026-07-31. The `openai/chatkit-js` repo is Apache-2.0 and was pushed 2026-07-31. The `openai/chatkit-python` server SDK is Apache-2.0 and was pushed 2026-05-19. Sources: https://registry.npmjs.org/@openai%2Fchatkit-react, https://github.com/openai/chatkit-js, https://github.com/openai/chatkit-python
- **Coupling.** High. The JS script loads from `https://cdn.platform.openai.com/deployments/chatkit/chatkit.js`. The hosted path requires your server to call OpenAI's ChatKit sessions API with a workflow ID and return a client secret. Source: https://github.com/openai/chatkit-js (README), https://developers.openai.com/api/docs/guides/chatkit
- **Custom backend.** Possible. `apiURL` is "Endpoint that implements the ChatKit server protocol," and it is required. The custom server must override `respond` and implement `chatkit.store.Store`. Source: https://developers.openai.com/api/docs/guides/custom-chatkit. The protocol and the widget UI are still OpenAI's; the docs do not describe a multi-provider model story. The one model in the sample is `gpt-6-astra`.
- **Deprecation (dated).** "Agent Builder-hosted ChatKit workflows are in a transition window" and "the product is scheduled to shut down on November 30, 2026." The docs recommend building on your own server-side agent implementation for new apps. Sources: https://developers.openai.com/api/docs/guides/chatkit, https://developers.openai.com/api/docs/guides/custom-chatkit

### deep-chat

- **Licensing and maintenance.** MIT. `deep-chat-react` 2.5.1, published 2026-08-27. Repo pushed 2026-10-12, about 3.7k stars. Sources: https://registry.npmjs.org/deep-chat-react, https://github.com/OvidijusParsiunas/deep-chat
- **Scope.** A customizable chat component with "Connect to any API," readable stream support, markdown, file send and receive, speech, and custom elements. The README lists framework wrappers for React, Vue, Svelte, Angular, Solid, and others. Tool calls, reasoning, diffs, branching, and artifacts are not evidenced in the README. Treat it as a chatbot widget rather than an agent-transcript UI.

### MCP-UI and MCP Apps (protocol-level, interactive tool UI)

- **MCP-UI.** `@mcp-ui/client` 7.1.1, published 2026-05-09, Apache-2.0 (npm). Repo `MCP-UI-Org/mcp-ui` is Apache-2.0 and was pushed 2026-09-16. It renders UI resources served by MCP servers. Sources: https://registry.npmjs.org/@mcp-ui%2Fclient, https://github.com/MCP-UI-Org/mcp-ui
- **MCP Apps.** `modelcontextprotocol/ext-apps` (pushed 2026-09-25) is described as "Build interactive UIs for MCP tools... that render inline in Claude, ChatGPT and any other compliant chat client." Its LICENSE badge is Apache-2.0; GitHub reports NOASSERTION, so verify the LICENSE file. Spec version 2026-01-26. Source: https://github.com/modelcontextprotocol/ext-apps
- **Fit.** Relevant if Ralphie exposes its own MCP tool results as interactive panels. Not a chat UI library.

### `@pierre/diffs` (diff rendering)

- **Licensing and maintenance.** Apache-2.0 (package.json `license` and repo `pierrecomputer/pierre` LICENSE). `@pierre/diffs` 1.5.2, published 2026-10-05, peers React 18 or 19. Repo pushed 2026-10-11. Sources: https://registry.npmjs.org/@pierre%2Fdiffs, https://github.com/pierrecomputer/pierre
- **Scope.** React and vanilla diff and file renderer on Shiki, with virtualization, a worker pool, and SSR, plus a multi-file `CodeView` (v1.2.0). Docs at https://diffs.com/docs (from search; the page was not fetched directly). Fills the diff gap in AI Elements.

### Reference app: vercel/ai-chatbot

- Reference Next.js app built on AI SDK, about 21k stars, pushed 2026-07-08. GitHub reports license NOASSERTION; the LICENSE file was not checked. Use as a reference only. Source: https://github.com/vercel/ai-chatbot

## Protocols (for decoupling)

| Protocol | Owner | License (verified) | What it standardizes | Decoupling value for Ralphie |
|---|---|---|---|---|
| AI SDK UI message stream | Vercel AI SDK | Apache-2.0 (repo) | Message parts, tool states, approvals, data parts, over an SSE-like stream | Documented for non-AI-SDK servers; a custom `ChatTransport` consumes it. Ties the UI to AI SDK types (`ToolUIPart`) |
| AG-UI | CopilotKit and partners (AG-UI Protocol org) | MIT | Run lifecycle, text, reasoning, tool calls, state, activity, custom events; transport-agnostic | Best neutral wire contract; supported by assistant-ui and CopilotKit. Spec and SDK are young (client 1.0.2) |
| MCP Apps / MCP-UI | MCP ecosystem | Apache-2.0 | Interactive UI resources delivered by MCP servers | Relevant for tool-result panels, not for transcripts |
| ChatKit server protocol | OpenAI | MIT/Apache-2.0 (SDKs) | ChatKit session and events, served from your backend | Works, but the protocol and the widget are OpenAI's; treat as coupled |

Sources: https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol, https://docs.ag-ui.com/concepts/events, https://github.com/modelcontextprotocol/ext-apps, https://developers.openai.com/api/docs/guides/custom-chatkit

## Fit against the requested patterns

| Pattern | Best candidate(s) | Evidence level |
|---|---|---|
| Streaming markdown with code highlighting | Streamdown (+ `@streamdown/code`), AI Elements `CodeBlock` | Documented |
| Tool-call and tool-result rendering | AI Elements `Tool`; assistant-ui tool UIs; LangChain tool cards (LangGraph only) | Documented |
| Collapsible reasoning or thinking | AI Elements `Reasoning` (auto open and close); prompt-kit `reasoning`; assistant-ui `showThinking` via AG-UI | Documented |
| Artifacts or side panels | AI Elements `Artifact` (container; side-panel layout not stated); LlamaIndex widgets | Partial |
| Diffs | `@pierre/diffs` | Documented; no AI Elements diff component |
| Human-in-the-loop approvals | AI Elements `Confirmation` with AI SDK `addToolApprovalResponse`; LangChain interrupts (LangGraph); CopilotKit `useHumanInTheLoop` | Documented for AI SDK and LangChain; unverified for assistant-ui and CopilotKit with AG-UI |
| Message branching and editing | assistant-ui (LocalRuntime); LangChain agent-chat-ui | Documented; not built into AI SDK `useChat` |
| Attachments | AI Elements `PromptInput` and `Attachments`; assistant-ui | Documented |
| Thread list | assistant-ui (`useRemoteThreadListRuntime` with custom adapter); CopilotKit (hosted persistence) | Partial; custom work either way |
| Generative UI | CopilotKit (`useFrontendTool` with `render`); MCP Apps | Documented |
| Custom or BYO event stream | AG-UI; AI SDK custom `ChatTransport`; assistant-ui ExternalStore and DataStream | Documented |

## Ralphie-specific fit

- **Event mapping.** `assistant_text` with `kind: "thinking"` maps to reasoning parts. `tool_call` and `tool_result` map to tool parts, joined by `callId`. `usage` sums into a data part or AG-UI custom event (the type says consumers sum the events). `error` maps to an error part or `RUN_ERROR`. `session_started` and `session_finished` map to run start and finish. Source: `/Users/beremaran/projects/ralphie/src/harness/ports.ts`.
- **Gaps.** No approval events, no diff event (diffs would come from `tool_result` text or from Git), no artifact event, and no per-session status beyond start and finish. A web UI for Ralphie needs its own model for the issue list, session status, pause and stop, and approvals surfaced by the harness, if any.
- **Authority boundary.** A web UI should send only control intents (pause, stop) through a deterministic service. It should not give the browser direct git or GitHub authority. This matches `docs/safety.md`.

## Open questions

1. **assistant-ui approvals.** The tool-UI guide returned 404. I could not confirm the human-approval or interrupt API. Check the current docs before relying on it.
2. **AI SDK approval API.** The AI SDK tool-usage page says approval is enabled with `toolApproval` on `streamText` and that `needsApproval` is deprecated. The AI Elements `Confirmation` example uses `requireApproval: true`. These disagree; verify the current API against the AI SDK version you pin.
3. **Version mismatch.** AI Elements `packages/elements/package.json` depends on `ai` `^6.0.105`; npm's latest `ai` is 7.0.138. Check that AI Elements works with `ai` 7 before adopting.
4. **ChatKit "any model" claim.** The sample uses `gpt-6-astra`. The docs do not state which models or providers the custom server can use. Treat multi-provider support as unverified.
5. **CopilotKit with AG-UI.** The HITL docs did not address custom AG-UI agents. The self-hosting page returned 404. Verify the self-hosted runtime path and which features require the hosted platform.
6. **AG-UI transport detail.** The events page does not list transports. The architecture page names SSE, WebSocket, and webhooks, but the built-in `HttpAgent` lists only SSE and binary HTTP. Verify before choosing a transport.
7. **NLUX licensing.** The restrictions in sections 3.6 and 3.7 need legal review before any use. The package's npm metadata reports MPL-2.0 alone.
8. **deep-chat, prompt-kit, and LlamaIndex feature depth.** README-level claims only. Tool-call and reasoning behavior were not verified at the code level.
9. **MCP Apps license.** The README badge says Apache-2.0; GitHub reports NOASSERTION. Confirm against the LICENSE file.
10. **Stale candidates.** LlamaIndex chat-ui (2025-08), NLUX (2024-08 npm), and Chatscope (2025-05) show little recent activity. Re-check before adopting.
11. **Branching in AI SDK.** Not documented. If the design requires branching, either use assistant-ui's runtime or build branching on top of the AI SDK message model.
12. **Framework fit.** This research assumed a React SPA. Ralphie's runtime is Bun. Verify that the chosen stack bundles well under Bun and does not require Next.js (AI Elements docs mention Next.js prerequisites).

## Method and limits

- Pages that returned 404 during research: assistant-ui `custom-backend`, `guides/tool-ui` (both `.md` and non-`.md` forms), ai-sdk.dev `elements` paths (redirected to elements.ai-sdk.dev), CopilotKit `concepts/self-hosting`, and `docs.nlkit.com` fetched without the expected page. Each affected claim is marked as unverified above.
- Where a claim came from search-result snippets rather than a fetched page, the text says so (Streamdown plugins, Pierre diffs docs, assistant-ui thread-list persistence).
- No code was run, no package was installed, and no files other than this one were changed.
