# Ralphie web UI: app shell and non-AI components

Scope: the non-AI parts of a Ralphie web UI (app shell, navigation, issue and run lists, dashboard, command palette, toasts, resizable layout, keyboard shortcuts, state, routing, tables, virtualization, logs and code views, charts, build). Chat and transcript libraries are covered in `docs/research/ai-web-ui-frameworks.md` and are not re-analyzed here.

Assumption: `docs/research/ralphie-web-ui.md` did not exist when this was written (only `ai-web-ui-frameworks.md` is in `docs/research/`). The recommendations below assume the assistant-ui / AI Elements direction from the prior survey: Tailwind v4 plus shadcn-registry (Radix-flavored) components. If the Ralphie-specific doc picks a different primary stack, re-check the component-layer section first.

Verification date: 2026-10-13. Versions and dates come from the npm registry (`https://registry.npmjs.org/<pkg>`) and were read directly. Peer ranges are from the same registry metadata. "Unpacked size" is a package-size figure, not a shipped bundle size. Official pages are cited where they were read; claims without a citation are marked as inference or unverified.

## Summary

Recommended stack (one coherent set, all MIT or Apache-2.0, all self-hostable, no hosted service required):

- **Build:** Vite 8 (Rolldown), with the first-party `@tailwindcss/vite` plugin and `@tanstack/router-plugin`. The web UI is a static SPA emitted at publish time.
- **Styling and components:** Tailwind CSS v4 with shadcn/ui components copied into the repo, using the **Radix** flavor to match the AI-library components. Base UI is the shadcn default for new projects as of July 2026, so the flavor choice is an open question (see below).
- **Routing:** TanStack Router (file-based through the Vite plugin).
- **Data:** TanStack Query for run-history fetches. A Zustand store holds the live event stream (sessions, transcripts, status).
- **Layout and UX:** react-resizable-panels (split panes), cmdk (command palette), sonner (toasts), tinykeys (shortcuts).
- **Lists and logs:** TanStack Table for tables, TanStack Virtual for long transcript and event-log lists, Shiki (fine-grained `shiki/core`) for code blocks.
- **Deferred:** xterm.js (only if raw ANSI terminal output must be reproduced) and a chart library (use plain CSS bars for durations and outcomes in v1).

Fallback stack: the same router, data, and utility layers, with the component layer switched to **Base UI** primitives (the shadcn Base flavor, MIT). If the copy-in shadcn workflow is rejected, use **HeroUI v3** (Apache-2.0, packaged, built on React Aria Components and Tailwind v4), accepting that its tokens will not match the AI-library components.

## Recommended stack (per-category table)

| Category | Pick | Version / date (npm) | License | Why | Alternatives considered |
|---|---|---|---|---|---|
| Styling engine | Tailwind CSS v4 (`tailwindcss` + `@tailwindcss/vite`) | 4.3.3, 2026-07-16 | MIT | Required by the AI libraries and shadcn. CSS-first config (`@theme`) with no `tailwind.config.js`. First-party Vite plugin. | Tailwind v3 (no reason to pick it now); UnoCSS, Panda CSS (would not match the AI-library registry output) |
| Component source | shadcn/ui CLI (copy-in components, `shadcn` 4.21.4, 2026-10-07) | CLI 4.21.4 | MIT | Same registry the AI Elements and assistant-ui components are installed from. Components live in the repo, so no runtime design-system dependency. | Mantine, Radix Themes, HeroUI (see below) |
| Primitives (default) | Radix Primitives (`radix-ui` 1.8.1; `@radix-ui/react-dialog` 1.3.1) | 1.8.1 | MIT | Matches the Radix-based AI components. Peer range `^19` supports React 19. | Base UI (see open questions) |
| Primitives (fallback) | Base UI (`@base-ui/react` 1.9.0, 2026-10-09) | 1.9.0 | MIT | Unstyled and tree-shakable per its quick-start. shadcn made it the default for new projects in July 2026 and keeps Radix supported. | React Aria Components (Apache-2.0, 1.22.1); Ark UI (MIT, 5.39.3) |
| App routing | TanStack Router (`@tanstack/react-router` 1.170.42 + `@tanstack/router-plugin`) | 1.170.42, 2026-10-10 | MIT | Typed routes and search params (useful for run and issue deep links). File-based routing through a Vite plugin, with `autoCodeSplitting` option. | React Router 8 (`react-router` 8.4.0, 2026-09-15, MIT; peer `react >=19.2.7`, so it pins React 19.2.7 or newer) |
| Server/run-history data | TanStack Query (`@tanstack/react-query` 5.104.2, 2026-10-11) | 5.104.2 | MIT | Caching, retry, and invalidation for run lists and history. Peer `^18 \|\| ^19`. | SWR; hand-rolled fetch |
| Live stream state | Zustand (`zustand` 5.0.15, 2026-08-13) | 5.0.15 | MIT | Small store for high-frequency session events, outside the Query cache. Peer `>=18`. | Jotai (`jotai` 3.0.1, 2026-09-29, MIT) if atom-level subscriptions are needed |
| Tables | TanStack Table (`@tanstack/react-table` 9.3.1, 2026-10-12) | 9.3.1 | MIT | Headless sorting, filtering, and column state for run and issue tables; shadcn's data-table pattern is built on it. Peer `>=18`. | Glide, AG Grid (not needed at this scale) |
| Virtualization | TanStack Virtual (`@tanstack/react-virtual` 3.14.17, 2026-10-12) | 3.14.17 | MIT | Headless, small (unpacked 63.7 kB), same family as Table and Router. Works for fixed or measured row heights. | react-virtuoso (`react-virtuoso` 4.18.16, 2026-09-29, MIT): simpler for variable-height, chat-like rows; use it if measured-row transcripts are hard to get right with TanStack Virtual |
| Split panes | react-resizable-panels (`react-resizable-panels` 4.14.4, 2026-10-10) | 4.14.4 | MIT | Group/Panel/Separator with min/max/collapsible and `defaultLayout` persistence; `role="separator"` with ARIA. Peer `^18 \|\| ^19`. | Hand-rolled splitter; Allotment (not checked) |
| Command palette | cmdk (`cmdk` 1.1.1) | 1.1.1, **2025-03-14** | MIT | Unstyled command menu with filtering, keywords, and a `Command.Dialog` wrapper. Also the basis of shadcn's Command component. Peer `^18 \|\| ^19`. | Build the palette on Radix Dialog plus a filter function (fallback if cmdk stays stale) |
| Toasts | sonner (`sonner` 2.0.8, 2026-08-09) | 2.0.8 | MIT | shadcn deprecated its own toast in favor of sonner (shadcn React 19 notes). Peer `^18 \|\| ^19`. | Radix Toast (shadcn's older path) |
| Keyboard shortcuts | tinykeys (`tinykeys` 4.0.1) | 4.0.1 | MIT | Tiny key-binding helper with no peer dependencies. Covers pause/stop and palette shortcuts. | `@tanstack/react-hotkeys` 0.13.0 (2026-10-04, MIT; pre-1.0, newer) ; react-hotkeys-hook 5.3.3 (MIT) |
| Code highlighting | Shiki (`shiki` 4.5.0, 2026-10-01), fine-grained `shiki/core` import | 4.5.0 | MIT | Same highlighter the AI Elements `CodeBlock` uses. Shiki's web bundle is 3.8 MB minified / 695 kB gzip and the full bundle 6.4 MB / 1.2 MB gzip, so only the themes and languages actually used should be imported. | Prism (not checked); Highlight.js (not checked) |
| Terminal view | None in v1 (plain virtualized log) | n/a | n/a | Ralphie's events are structured (`assistant_text`, `tool_call`, `tool_result`, …), not a PTY stream. A plain log with a monospace style covers the need. | xterm.js (`@xterm/xterm` 6.0.0, 2025-12-22, MIT): needed only for raw ANSI fidelity; v6 removed the canvas renderer, so use the DOM or WebGL renderer |
| Charts | None in v1 (CSS bars) | n/a | n/a | Durations and outcome counts can be rendered with a few CSS bars. Avoids a large dependency. | Recharts (`recharts` 3.10.1, MIT, peer `^16.8…^19`) if a real chart is needed later |
| Bundler | Vite 8 (`vite` 8.3.4, 2026-10-08) | 8.3.4 | MIT | Rolldown-based; Vite 8 announcement says "up to 10-30x faster builds" and the same plugin API. Mature Tailwind v4 and TanStack Router plugins are Vite-first (see the TanStack and Tailwind docs). | Bun.build + `bun-plugin-tailwind` (fallback, below) |

Fallback build: Bun's bundler accepts HTML entrypoints through `Bun.serve()` routes and a documented Tailwind route through `bun-plugin-tailwind` (MIT, `0.1.2`, last published 2025-10-09). Bun's docs say the plugins work in the `Bun.build()` JS API but not in the CLI, so the existing `scripts/build.ts` would need to call `Bun.build` with the plugin. The plugin is old, and TanStack Router's file-based codegen is documented only for Vite, so this path needs a code-based route tree.

## Compatibility notes with the AI libraries

- **Tailwind v4 is the shared styling layer.** The shadcn Tailwind v4 page calls for moving `:root` and `.dark` tokens out of `@layer base`, using `@theme inline`, and `size-*` in place of paired `w-*`/`h-*`. These are the same tokens AI Elements and assistant-ui expect when their components are copied in. Source: https://ui.shadcn.com/docs/tailwind-v4
- **Radix matches the AI components.** Keeping the Radix flavor means the copied AI-library components and the shell components share one primitive family. Radix is not deprecated by shadcn; the July 2026 changelog says "Radix is not being deprecated" and that "every update and new component will ship for both libraries." Source: https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default
- **Base UI as default.** The same changelog says "Starting today, Base UI is the default component library in shadcn/ui," and existing projects "do not need to migrate." The AI-library registry output may therefore arrive as Base UI code. Pick one flavor per app and do not mix Radix and Base UI primitives in one project. (Inference: mixing would double the primitive set and complicate focus and portal behavior; not tested here.)
- **Mantine (not recommended).** Mantine 9.7.2 (2026-10-11, MIT) has a React 19.2 peer (`^19.2.0`) and ships its own theme tokens. Its CSS-layers guide says to import `@mantine/*/styles.layer.css` when import order cannot be controlled, which wraps Mantine styles in `@layer mantine`. Source: https://mantine.dev/styling/css-layers/ was not fetchable (404); the layer behavior was taken from the Mantine help page https://help.mantine.dev/q/styles-order and the Mantine layer summary in search results (https://mantine.dev/changelog/7-1-0). Mantine's docs do not cover Tailwind v4. A layer order such as `@layer theme, base, mantine, components, utilities;` before `@import "tailwindcss";` is a plausible setup inferred from the MUI and Clerk examples, but it is untested. Two design systems (Mantine tokens and shadcn/AI tokens) in one app is the real problem: visual drift and double CSS. Avoid.
- **Radix Themes (not recommended).** Radix Themes 3.3.0 (2026-01-31, MIT) is a pre-styled library that requires its own stylesheet, `@radix-ui/themes/styles.css`, and configures appearance through `Theme` props. Its docs do not mention Tailwind. It would fight the shadcn/Tailwind tokens of the AI components. Source: https://www.radix-ui.com/themes/docs/overview/getting-started
- **HeroUI v3 (fallback).** HeroUI 3.2.6 (2026-09-17, Apache-2.0) is "built on Tailwind CSS v4 and React Aria Components," requires React 19 and Tailwind v4, and is installed as a package rather than copied. Good if packaged components are wanted. Its tokens differ from shadcn's, so the AI-library components would need restyling. Source: https://www.heroui.com/docs/react/getting-started
- **Park UI / Ark UI (not recommended for this stack).** Ark UI 5.39.3 (2026-10-05, MIT) is a solid headless set (zag state machines, React peer `>=18`). Park UI is built on Ark and Panda CSS, not Tailwind, so it does not match the AI components. The search for a 2026 Park UI release found nothing conclusive, so its maintenance status is unverified.
- **React Aria Components (fallback for a11y-critical controls).** `react-aria-components` 1.22.1 (2026-10-09, Apache-2.0) is headless with data-attribute state. Its Tailwind page redirected and was not fetchable as read (404 at `react-spectrum.adobe.com/react-aria/tailwind.html`; redirect to `react-aria.adobe.com/tailwind` returned 404 too). shadcn added React Aria as a base option in July 2026 (title in the changelog index only; body not read). Source index: https://ui.shadcn.com/docs/changelog

## Layout, state, and data notes

- **Resizable panels.** The react-resizable-panels README documents Group, Panel, and Separator, `defaultLayout` for persisting layouts across reloads, `onLayoutChanged`, and that "Separators … are recommended as they improve keyboard accessibility" (`role="separator"`). It does not claim to be unstyled, and it does not state React version support in the README; the npm peer range `^18 || ^19` is the source for that. Source: https://github.com/bvaughn/react-resizable-panels
- **Command palette.** cmdk's README describes an unstyled menu that filters and sorts items, with `keywords`, `shouldFilter={false}`, and a `Command.Dialog` built on Radix Dialog. The README FAQ says React 18 is required (the component uses `useId` and `useSyncExternalStore`). Maintenance is the concern: the npm latest is 1.1.1 from 2025-03-14, and the repo page shows 24 open PRs and no release listing. Source: https://github.com/pacocoursey/cmdk
- **TanStack Router + Vite.** The docs say to add `tanstackRouter({ target: 'react', autoCodeSplitting: true })` in `vite.config.ts` before `@vitejs/plugin-react`, with routes under `./src/routes` and a generated `routeTree.gen.ts`. The docs do not explain `autoCodeSplitting` tradeoffs and do not mention SPA-only mode, so a client-only setup is an inference from the Vite example. Source: https://tanstack.com/router/latest/docs/framework/react/installation/with-vite
- **TanStack Query and live streams.** The advanced-SSR guide has no pattern for SSE or live updates, so the Query-plus-Zustand split (Query for history, Zustand for the live stream) is a design recommendation, not a documented TanStack pattern. Source checked: https://tanstack.com/query/latest/docs/framework/react/guides/advanced-ssr
- **Virtualized logs.** TanStack Virtual's package peer range covers React 16 through 19 (`^16.8 … ^19`). The TanStack Virtual docs were not fetched; sizing is from the registry metadata only. Virtuoso is the fallback for variable-height transcript rows.
- **Shortcuts.** tinykeys has no peer dependencies, which keeps it compatible with any React version the rest of the stack needs. `@tanstack/react-hotkeys` is newer and pre-1.0; prefer it only if its maintenance profile is verified.

## Packaging impact on the npm bundle

Current facts (from `package.json` and `scripts/build.ts`): the npm `files` list ships `dist/ralphie.js` and docs; the CLI build bundles with `Bun.build` for `target: "bun"` and keeps `@opentui/core` external so npm installs it from `dependencies`.

Recommended packaging:

1. **Web libraries go in `devDependencies`.** The Vite build inlines React, Tailwind output, and the UI libraries into static files at publish time. Users installing the CLI should not pay the install cost for web-only packages. Only the server pieces that the CLI runs (a small `Bun.serve` static-file handler, the SSE endpoint) are runtime code.
2. **Ship built assets, not sources.** Add the emitted web directory (e.g. `dist/web/`) to the `files` array. Keep `dist/ralphie.js` as the single CLI entry.
3. **Avoid large language grammars.** Shiki's full bundle is 6.4 MB minified (1.2 MB gzip), and its web bundle is 3.8 MB (695 kB gzip). Import only the themes and languages used through `shiki/core`, or ship no highlighter until a code view needs it.
4. **Keep the CLI's `build` and `check` scripts separate from the web build.** The existing `source:audit` runs from `index.ts` and `scripts/build.ts`; a web build entry will need to be documented in `docs/development.md` and may need its own audit exceptions per AGENTS.md. Architecture rules (no `node:fs` in app code, adapters only in `runtime.ts`) still apply to the server half.
5. **Size is unmeasured.** The unpacked package sizes above (for example Base UI 10.4 MB, Mantine 10.0 MB) are the npm tarball contents, not shipped bytes. Measure the built `dist/web` after a spike before committing to a library.

## Risks

- **cmdk maintenance.** Last npm release is 2025-03-14. If it stalls, the command palette needs a Radix Dialog plus custom filter fallback.
- **Major-version churn.** TanStack Table is at 9.x (latest 2026-10-12), react-resizable-panels at 4.x, Vite at 8.x, and react-router at 8.x. Check each changelog before pinning; the React 19 peer ranges are from the registry, not from migration guides.
- **React version pin.** React is at 19.3.0 (2026-09-09). react-router 8 requires `react >=19.2.7`, Mantine requires `^19.2.0`. Pin React to a version all chosen libraries accept.
- **shadcn default flip.** Base UI became the default for new shadcn projects in July 2026. AI-library registry items may be generated for Base UI and not Radix, which would force either a Base-flavored shell or manual adaptation.
- **Tailwind v4 browser support.** The Tailwind v4 announcement page read here does not state browser versions (the caniuse link is about `@starting-style` only). The installation docs (`/docs/installation`) were not fetched. Confirm the target browser list before relying on Tailwind v4 features.
- **Bun plugin is stale.** `bun-plugin-tailwind` 0.1.2 was last published 2025-10-09 and its use is limited to the `Bun.build()` JS API.
- **Unverified Park UI release status and React Aria shadcn details.** Both were only partly confirmed; treat them as open.

## Open questions

1. **Which primitive flavor do assistant-ui and AI Elements generate?** The prior survey says assistant-ui is Radix/shadcn-based, but the registry flavor (Radix or Base UI) was not confirmed here. Check the assistant-ui and AI Elements registry output before committing to Radix or Base UI.
2. **Is Tailwind v4 supported on the browsers the UI must reach?** Check https://tailwindcss.com/docs/installation for the current browser matrix.
3. **Does TanStack Router's file-based codegen work for a client-only SPA without a server?** The Vite docs fetched here do not say. Confirm against the file-based routing reference.
4. **Is cmdk still maintained?** Check the repo's commit and release activity before adopting it; the decision depends on that.
5. **How much web bundle size is acceptable for the CLI's npm package?** Set a budget before choosing between Vite-based and Bun-based builds, and measure the Shiki and UI-library contributions.
6. **Does the UI need a PTY-style terminal view?** If raw ANSI output from harness CLIs must render faithfully, xterm.js 6 moves the decision (DOM vs WebGL renderer) into the spike.

## Sources

- npm registry metadata (versions, dates, licenses, peer ranges): https://registry.npmjs.org/ (per-package `/<name>` queries, 2026-10-13)
- Bun fullstack HTML imports and Tailwind plugin: https://bun.com/docs/bundler/fullstack
- shadcn Tailwind v4 setup and React 19 notes: https://ui.shadcn.com/docs/tailwind-v4
- shadcn Base UI button page (Base UI tabs, CLI install): https://ui.shadcn.com/docs/components/base/button
- shadcn "Base UI as the Default" (July 2026): https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default
- shadcn changelog index (2026 entries): https://ui.shadcn.com/docs/changelog
- Mantine style order help: https://help.mantine.dev/q/styles-order
- Mantine layer summary: https://mantine.dev/changelog/7-1-0
- Radix Themes getting started: https://www.radix-ui.com/themes/docs/overview/getting-started
- HeroUI v3 getting started: https://www.heroui.com/docs/react/getting-started
- Base UI quick start: https://base-ui.com/react/overview/quick-start
- TanStack Router with Vite: https://tanstack.com/router/latest/docs/framework/react/installation/with-vite
- TanStack Query advanced SSR guide (no live-update pattern): https://tanstack.com/query/latest/docs/framework/react/guides/advanced-ssr
- Tailwind CSS v4 announcement: https://tailwindcss.com/blog/tailwindcss-v4
- Vite 8 announcement: https://vite.dev/blog/announcing-vite8
- xterm.js releases (v6 breaking changes): https://github.com/xtermjs/xterm.js/releases
- react-resizable-panels README: https://github.com/bvaughn/react-resizable-panels
- cmdk README: https://github.com/pacocoursey/cmdk
- Shiki bundles guide: https://shiki.style/guide/bundles
- Prior research: `docs/research/ai-web-ui-frameworks.md` (local)
- Local build context: `/Users/beremaran/projects/ralphie/scripts/build.ts`, `/Users/beremaran/projects/ralphie/package.json`
