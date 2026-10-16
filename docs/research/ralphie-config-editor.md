# Ralphie configuration editor: best practices and design

> **Historical, pre-1.0 research.** This file records the state of the code when
> it was written. "Config is read once at run start and never reloaded" is
> history: settings are now re-read at each issue start (ADR-0010) and the
> config directory holds `config.yaml` plus one file per tracked repository; see
> `docs/configuration.md` for the built 1.0 contract.

Research date: 2026-10-13. Scope: a configuration editor for Ralphie's planned React web UI. It must read and write the YAML config file, validate it against the code's schema, and stay free of vendor lock-in. Ralphie code facts are cited as `path:line`. External claims are cited with URLs. Where a primary source did not state a fact, the text says so instead of guessing.

## Summary

1. **Keep the zod schema in `src/config/settings.ts` as the single source of truth.** Derive the JSON Schema for editor intellisense from it with `z.toJSONSchema` (zod docs: https://zod.dev/json-schema). Derive form fields and validation from the same schema through a Standard Schema-aware form library, not by hand-written duplicates.
2. **Offer a form tab and a raw YAML tab, sharing one document model.** The form covers the common keys. Raw YAML covers everything, including comments and repository entries. Both feed the same validate-then-save pipeline.
3. **Write YAML with the `yaml` (eemeli) Document API, not with `Bun.YAML.stringify` or js-yaml.** The Ralphie CLI reads with `Bun.YAML.parse` today (`src/config/adapters/yaml-file.ts:28`). `ralphie init` writes a commented starter file (`src/config/init.ts:44-65`). Any save path that drops comments would damage user files. eemeli's docs describe comment handling as possible but "not completely stable" for trailing comments, so golden-file tests are required.
4. **Save through a temp-file, fsync, and rename sequence, guarded by a content hash.** Refuse the save if the file on disk changed since the editor loaded it. Show a diff before writing. Keep one rolling backup. Ralphie already uses temp-file plus rename in `src/run/adapters/state.ts:15-18`.
5. **Lock the local server down explicitly.** Bind to `127.0.0.1`, validate the `Host` header, check `Origin` and `Sec-Fetch-Site` on every mutating request, require a per-launch token, and use JSON-only request bodies. Vite's defaults (for example allowing all IP-address hosts) are weaker than what this server needs. Jupyter's token and cookie model is the reference pattern.
6. **Config is read once at run start and never reloaded today.** The decision is to allow saving during a run and have the next picked-up issue use the saved config, while in-flight issues keep theirs. That needs a per-issue reload (see Decisions).
7. **Secrets are not in the config.** The schema is strict, so unknown keys (including any token field) are rejected. The editor should keep it that way and never read the environment.

Form library and editor choices are below. The main open decisions are the raw editor (Monaco with monaco-yaml versus CodeMirror 6) and whether to add the `yaml` npm dependency.

## Stack alignment

The other two research files named in the brief (`docs/research/ralphie-web-ui.md` and `docs/research/ralphie-web-ui-shell.md`) do not exist yet. Only `docs/research/ai-web-ui-frameworks.md` is present. That file leans toward assistant-ui plus AG-UI for the chat and monitoring surface (see its Summary and Recommendation sections). This document assumes a React and Tailwind stack with shadcn-style components, and it stays neutral about the form library. Revisit the form choice once the shell research lands.

## Ralphie config facts (from code)

### Location and discovery

- Default path: `$XDG_CONFIG_HOME/ralphie/config.yaml` when `XDG_CONFIG_HOME` is absolute, else `~/.config/ralphie/config.yaml` (`src/config/load.ts:46-57`). `--config <path>` overrides it, and a missing explicit file is an error (`src/config/load.ts:59-64`).
- There is no fallback. A missing file stops startup and points to `ralphie init` (`src/config/load.ts:59-64`, `docs/configuration.md:10-22`).
- Reading: `yamlConfigDocumentReader` returns `{found, content}` using `Bun.YAML.parse` (`src/config/adapters/yaml-file.ts:22-37`). The `ConfigDocumentReader` port is in `src/config/ports.ts:10-15`.
- Creating: `fileConfigDocumentWriter.createIfAbsent` uses `writeFile(..., { flag: "wx" })` and never overwrites (`src/config/adapters/file-writer.ts:11-27`). This is the only write path in the codebase. Ralphie never rewrites the user's file today.
- `ralphie init` detects harnesses on PATH and writes a commented starter (`src/config/init.ts:11-34`, `src/config/init.ts:79-101`, `src/command.ts:561-566`).

### Schema and validation library

- Library: zod v4 (`package.json` dependency `"zod": "^4.4.3"`; `bun.lock` pins `zod@4.4.3`). The schema is `src/config/settings.ts`.
- The top-level file schema is `z.strictObject` (`src/config/settings.ts:182-189`). Every nested object is also strict (for example `settings.ts:40-43`, `settings.ts:67-72`, `settings.ts:99-105`). Unknown keys fail.
- Per-repository entries are `repositoryEntrySchema` (`settings.ts:155-158`), which is the overridable settings plus `branch` and `verify`.
- Cross-field rules are `superRefine` checks: duplicate repository keys case-insensitively (`settings.ts:160-179`), and labels that map two triage roles to one label (`settings.ts:191-212`).
- Error formatting is already implemented. `issueLines` turns zod issues into `path: message` lines, rewrites unrecognized keys to "unknown key", and marks errors from `--set` (`src/config/load.ts:79-114`). Path rendering is `formatConfigPath` (`src/config/overrides.ts:16-28`).
- Removed keys have migration hints in `removedKeyMessages` (`src/config/load.ts:73-77`): `roles.preflight` points to `roles.hand-off-verifier`, while `roles.decomposer` and `limits.maxDecompositionDepth` are simply removed.

### `harnesses` and `roles`

- Harnesses: `HARNESS_NAMES = ["claude", "codex", "pi", "opencode"]` (`src/harness/ports.ts:120`). `UNVERIFIED_HARNESSES` is `["opencode"]` (`src/harness/ports.ts:129-131`), and `HARNESSES_WITHOUT_SAFE_MODE` is `["pi", "opencode"]` (`src/harness/ports.ts:134-137`).
- Per-harness keys (`settings.ts:99-109`): `model`, `effort`, `approval` (`safe` or `yolo`), and `experimental`. The startup check refuses OpenCode roles until `experimental: true` (`docs/configuration.md:143`).
- The seven roles: `HARNESS_ROLES` is `triager`, `hand-off-verifier`, `implementer`, `fixer`, `standards-reviewer`, `spec-reviewer`, `resolution-verifier` (`src/harness/ports.ts:101-111`).
- The `roles` schema (`settings.ts:121-131`) has nine keys: the seven roles, plus `default` and `reviewer`. The `reviewer` key is a shared assignment that both reviewer roles inherit (`src/harness/app/roles.ts:41-44`, `roles.ts:73-75`). It is not a role of its own, so the form should show it as a convenience alias.
- A role assignment is either a harness name or `{harness, model, effort}` (`settings.ts:112-119`). `model` and `effort` are free text (`nonEmptyString`). They are not enumerated.
- Resolution: `resolveRoleAssignments` (`src/harness/app/roles.ts:68-86`) falls back to `roles.default`, then to `DEFAULT_HARNESS = "claude"` (`roles.ts:39`). Reviewers prefer `roles.reviewer`. `fixer` follows the resolved `implementer` unless set. Harness defaults fill `model`, `effort`, and `approval` (`roles.ts:46-61`).
- Role-to-session mapping and access modes: `accessForRole` makes only `implementer` and `fixer` editing roles, using the configured approval; all other roles are `read-only` (`src/agent/sessions.ts:43-47`). Timeouts come from `limits.sessionTimeoutMinutes` (`src/agent/sessions.ts:62-80`).
- Model discovery exists: `ralphie models` queries every supported harness on PATH and rejects `--config` and `--set` (`src/command.ts:196-199`, and `src/harness/adapters/models.ts`). This is the source for a dynamic model list in the editor.

### Defaults

Defaults come from zod `.default()` and `.prefault({})` (`settings.ts:40-147`), plus the constants at `settings.ts:15-21`:

- `workspace` `~/.ralphie`, `approval` `safe`, `roles.default` effectively `claude`, `intake.sort` `created:asc`, `triage.enabled` `false`, label names equal to the role names, `limits.implementationAttempts` 3, `reviewRounds` 5 (max 20), `verificationFixes` 5, session timeouts 60 (edit) and 15 (read-only) minutes.
- `docs/configuration.md:117-118` says the example block's values "are the defaults". That is wrong for `harnesses.claude.model: opus` and the other example values, and the example includes the removed key `limits.maxDecompositionDepth` (`docs/configuration.md:103`). Copying that example fails validation. Fix it when the editor ships (see Documentation).

### Removed and deprecated keys

- `roles.preflight` (replaced by `roles.hand-off-verifier`), `roles.decomposer` and `limits.maxDecompositionDepth` (removed) (`src/config/load.ts:73-77`, `docs/configuration.md:163-166`).
- Removed flags map to config keys in `docs/configuration.md:257-273`. The CLI rejects them (`src/command.ts:70-89`, `src/command.ts:138-158`).

### Secrets handling

- Ralphie stores no credentials. Sessions use each harness CLI's own login (`docs/configuration.md:131-134`). GitHub access uses `gh` and `GH_TOKEN`/`GITHUB_TOKEN` (`docs/configuration.md:37`).
- The schema has no credential field, and strict objects reject any unknown key (`settings.ts:40`, `settings.ts:182`). A pasted token therefore fails validation under a known key, or under an unknown key. Neither is saved.
- `src/config` has no token or secret handling (grep for `token|secret|apikey|password` returned nothing).

### Live reload

- The config is loaded once. `resolveRalphieConfig` runs once, from `runCommand` (`src/command.ts:607-609`), and the result `config` is passed through the run (`src/command.ts:614-645`). Nothing watches the file. `loadSettings` has one call site (`src/options.ts:46`).
- Consequence today: a run uses the config from its start, and a later edit affects only the next run. The per-issue reload decision changes this (see Decisions).

## External best practices

### Schema as single source of truth

- `z.toJSONSchema` defaults to Draft 2020-12 and represents the output type by default. Setting `io: "input"` gives the input type, which is the right view for a file a user writes (defaults become optional). Transforms are unrepresentable and throw by default. Source: https://zod.dev/json-schema
- Refinements and `superRefine` checks are not listed in that page's unrepresentable set. The page's general rule is that checks convert "to their closest JSON Schema equivalent". The page does not document how cross-field `superRefine` callbacks are represented, so verify by generating the schema and checking the output for the repository-key and label-uniqueness rules. Assume they are not enforced by the JSON Schema; enforce them in the server validator.
- `strictObject` produces `additionalProperties: false` in the derived schema. This is what gives intellisense errors for unknown keys.
- The YAML language server reads JSON Schema drafts `draft-04`, `draft-07`, `2019-09`, and `2020-12`, and it accepts a modeline `# yaml-language-server: $schema=<url-or-path>` at the top of the file. Source: https://github.com/redhat-developer/yaml-language-server

### Form versus raw text

- **Form libraries.**
  - React Hook Form takes any validation library through `resolver`, with `zodResolver` from `@hookform/resolvers/zod` (https://react-hook-form.com/docs/useform#resolver). The resolver README does not state zod v4 support explicitly, though its Standard Schema section exists (https://github.com/react-hook-form/resolvers). Verify before adopting.
  - TanStack Form "natively supports all libraries following the Standard Schema specification", including Zod. A schema is passed to the `validators` prop, and "errors then propagate to the matching fields automatically". Schema validation does not return transformed values. Async validators are supported. Source: https://tanstack.com/form/latest/docs/framework/react/guides/validation
  - Standard Schema support is the vendor-neutral property here: the schema library can change without rewriting forms. Ralphie's schema is zod, so either choice works today.
  - shadcn/ui's form docs list React Hook Form, TanStack Form, and Formisch as options, without tying the component to zod (https://ui.shadcn.com/docs/components/radix/form).
- **Raw editors.**
  - Monaco with `monaco-yaml` gives JSON Schema-based completion, hovers, and validation, plus Prettier formatting. Setup is `configureMonacoYaml(monaco, { schemas: [...] })` with an inline schema or a URL (https://github.com/remcohaszing/monaco-yaml). The README does not name a Monaco version or peer dependency. The FAQ warns that a mismatched `monaco-editor` instance breaks it.
  - CodeMirror 6 with `@codemirror/lang-yaml` gives YAML highlighting, a Lezer parser, and indentation (https://github.com/codemirror/lang-yaml). The README mentions no lint or JSON Schema integration. The repository is marked archived (read-only, Apr 15 2026) on its page. Verify the package's status and its replacement before depending on it. Diagnostics would have to be built with `@codemirror/lint` from Ralphie's own validator.
  - Bundle size: no primary-source figures were retrieved. Measure with the bundler's metafile after a spike. Monaco is known to be large; lazy-load it and serve its assets from the local server, never from a CDN (CDN loading also breaks offline use).
- **Recommendation.** Ship a form tab built on TanStack Form with the zod schema passed directly, plus a raw tab lazy-loaded. For the raw tab, prefer Monaco with monaco-yaml if the measured bundle is acceptable, since it gives schema intellisense out of the box. Otherwise use CodeMirror 6 with custom diagnostics, after checking that the package is maintained.

### YAML round trip

- `yaml` (eemeli) exposes `parseDocument`, `Document`, and `toString`, and "allow[s] comments and blank lines to be handled programmatically". Every node has `comment` and `commentBefore`. The docs warn that "the library's comment handling is not completely stable, in particular for trailing comments", and that comments "may sometimes be associated with a different node" after write and read. Source: https://eemeli.org/yaml/v2/
- `Bun.YAML` documents only `parse`. The page does not claim comment or format preservation. Source: https://bun.com/docs/runtime/yaml
- `Bun.YAML.stringify(input, replacer?, space?)` converts a JS value to YAML. It is value-based, and the page does not mention comments or formatting. Writing with it would drop comments. Source: https://bun.com/reference/bun/YAML/stringify
- js-yaml describes itself as a "YAML 1.2 parser and serializer". Its README says nothing about comment preservation. Source: https://github.com/nodeca/js-yaml
- **Recommendation.** Use `yaml` for both reading and writing in the editor, using the Document API. Golden-file tests must cover comment placement (the `ralphie init` output is a good fixture, `src/config/init.ts:44-65`). Read with the same parser the CLI uses, or prove the two parsers agree on the value subset Ralphie accepts (YAML 1.2 booleans, quoted keys). A parser mismatch would let the editor accept a file the CLI rejects. Adding `yaml` is a new dependency, so check its license before adoption (not verified here).

### Validation UX

- Map every zod issue to a field path and render it inline. Ralphie's existing path formatter (`src/config/overrides.ts:16-28`) and the issue-line mapper (`src/config/load.ts:79-114`) should move into a pure function the editor can reuse, so the CLI and the UI show identical messages.
- Cross-field rules: run the full schema on every change (debounced) so `superRefine` errors (labels, duplicate repos) appear on the right field. TanStack Form's form-level validators can set per-field errors through a `fields` object, which fits this (https://tanstack.com/form/latest/docs/framework/react/guides/validation).
- Dynamic option lists: harnesses come from `HARNESS_NAMES`. Models come from `ralphie models`, which probes harnesses (`src/command.ts:196-199`). Effort is free text today, so the UI should offer suggestions from the harness probe, not a closed enum, unless the schema is tightened.
- Removed keys: show the migration text from `removedKeyMessages` (`src/config/load.ts:73-77`) on the raw line, plus a one-click "replace" action for `roles.preflight` where it is safe.
- Errors must not echo secret-like values. Zod messages include only paths and rules today, so keep it that way.

### Safe writes

- **Diff and preview.** Compute the diff between the loaded text and the proposed text, and show it before saving. The `yaml` Document makes a minimal textual change easier to review than a full re-serialization.
- **Atomic write.** Write to a temp file in the same directory, `fsync` it, then rename over the target. Node documents `FileHandle.sync()` as flushing "all data for the open file descriptor" to the device (https://nodejs.org/api/fs.html). The Node rename section was not retrievable, so the atomicity claim (same filesystem, POSIX `rename` replaces atomically) is not sourced here; confirm against Node's `fs.rename` page before relying on it. Ralphie's run state already uses the temp-file and rename steps (`src/run/adapters/state.ts:15-18`), though not the fsync.
- **Symlinks.** A rename replaces the link, which breaks dotfile-manager setups. Resolve the real path first and write there.
- **Conflict detection.** On load, record a SHA-256 of the file bytes. On save, re-read and compare. If they differ, reject with a conflict and offer "reload" or "overwrite with my version after review". mtime alone is not reliable (coarse timestamps), so use the hash as the authority and mtime only as a hint.
- **Backup or undo.** Keep one rolling backup (for example `config.yaml.bak`) before each replace. A richer history is optional. Keep backups next to the config, not in run history. AGENTS.md says run history must never store agent config or credentials (`AGENTS.md`, Architecture section), so backups in run history are off the table.
- **Permissions.** Preserve the file mode on replace.

### Precedent

- VS Code: the Settings editor is "a graphical front end for the same stored values", and the JSON file can be edited directly. Workspace settings override user settings, and for primitives and arrays the higher scope replaces the lower one, while objects merge. `settings.json` has full IntelliSense. Source: https://code.visualstudio.com/docs/getstarted/settings
  - Implication for Ralphie: the form and the raw file are two views of one file, not two stores. Ralphie's layering (`docs/configuration.md:39-52`) already matches this merge rule for mappings and replacement for lists and scalars.
- JSON Schema via modeline: the YAML language server's `$schema` modeline is the standard way to attach a schema to one file (https://github.com/redhat-developer/yaml-language-server). Ralphie could ship a generated `config.schema.json` and suggest the modeline in `ralphie init`'s output. That is a command-surface and docs change, so update CHANGELOG.md.
- Not verified: other OSS tools with dual form and raw editors. I did not find a primary source in this pass, so none is cited.

### Local server security

- Bind explicitly to `127.0.0.1`. Vite's default is `localhost`, and its docs warn that browsers may resolve to a different address than the one the server listens on (https://vite.dev/config/server-options). Use the IP literal.
- DNS rebinding and Host validation: Vite's `server.allowedHosts` documents that a bad host list "allows any website to send requests to your dev server through DNS rebinding attacks", and its default allows "all IP addresses" as well as `localhost` (https://vite.dev/config/server-options). Ralphie should allow only the exact `127.0.0.1:<port>` and `localhost:<port>` Host values and reject everything else with a 403.
- CORS: Vite's default CORS policy allows localhost origins, and its docs warn that permissive CORS lets "any website ... download your source code" (https://vite.dev/config/server-options). The config server should send no CORS headers at all.
- CSRF: OWASP recommends rejecting unsafe methods when `Sec-Fetch-Site: cross-site` is present, with Origin or Referer verification as the mandatory fallback. "Missing headers and `Origin: null` are not evidence of a same-origin request." For JSON APIs, a custom header is a defense, and a server should disallow `text/plain` bodies because they can be CSRF-vulnerable (https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).
- Auth token: Jupyter Server enables token authentication by default. The token can be sent in the `Authorization` header, passed as a URL parameter for the first visit, or entered in a login form. After the first visit, a cookie keeps the session (https://jupyter-server.readthedocs.io/en/latest/operators/security.html). Jupyter's page does not discuss Host or Origin checks, so take those from Vite and OWASP.
- Ralphie design: generate a random token per launch (use the injected `IdGenerator` or a crypto source behind an adapter), print the URL once, exchange it for an `HttpOnly; SameSite=Strict` cookie, and require `Content-Type: application/json` plus the Origin and Host checks on every mutating request. OWASP cautions against holding the synchronizer token in a cookie, so do not use the cookie as the CSRF token. The CSRF defense is the custom header and Origin check; the cookie only carries the session.
- Secrets: never read `GH_TOKEN`, `GITHUB_TOKEN`, or harness credentials into the editor. Refuse to save text containing common credential shapes (a heuristic, not sourced). Redact nothing else, because the file is the user's own.

## Recommended editor design

- **Document model.** One `ConfigDocument` value: the raw text, the parsed `yaml` Document, the content hash at load, and the last validation result. The form and the raw tab read and write this model. The form edits the Document through path-based setters, so comments survive.
- **Tabs.** Form (grouped by top-level key: roles and harnesses, intake and triage, labels, limits, repos) and Raw (YAML with schema intellisense and inline diagnostics).
- **Pipeline.** Edit, then debounced validate (`configFileSchema` on the merged result, using the same `loadSettings` logic minus the GitHub login), then diff preview, then save (hash check, temp write, fsync, rename, backup), then reload and show whether each changed key applies from the next issue or only from the next run.
- **Repository entries.** Use the `repos` tab to choose a key. Keys are validated against the `owner/repo` regex (`settings.ts:160-162`). The duplicate check is case-insensitive (`settings.ts:164-179`).

## Architecture placement

- The editor needs a config document port that does hash-checked reads and atomic writes. Add it to `src/config/ports.ts` alongside `ConfigDocumentReader` and `ConfigDocumentWriter` (`src/config/ports.ts:10-26`). The existing `ConfigDocumentWriter.createIfAbsent` remains for `init`.
- Adapters go in `src/config/adapters/` (for example `yaml-document-store.ts`, which uses `node:fs/promises` and `yaml`). Per `tests/architecture.test.ts:71-73` and `:81-104`, only `runtime.ts` and `command.ts` may instantiate adapters, and non-adapter code may not import `node:fs`.
- Pure logic goes in `src/config/app/` or `src/config/` modules with no I/O: the JSON Schema generation, the issue-to-path mapping (moved from `load.ts:79-114`), the diff computation, and the conflict decision. Clock and IDs are injected (AGENTS.md: "Application code never reads the clock, generates IDs, or builds workspace paths itself").
- The HTTP server is an inbound adapter. Put it under a new context (for example `src/web/adapters/`) or in `src/config/adapters/`, following the rule that `progress/adapters/tui.ts` renders only neutral events. It must not reach run state. Static UI assets are built by `scripts/build.ts`, which is one of the documented source-audit exceptions (`docs/development.md`).
- `source:audit` (`bun run source:audit`) must still pass. Test the editor through its production seam, not by importing the server in tests for coverage.
- Contract tests: a `ConfigDocumentStore` contract suite under `tests/contracts/` that the real adapter and an in-memory fake both pass (AGENTS.md testing conventions).

## Documentation that would need updating (AGENTS.md ownership)

- `docs/cli-reference.md`: any new `ralphie config` or `ralphie edit` command and its flags.
- `docs/configuration.md`: the editor, the rule for when saved changes take effect (next issue vs next run), and fixing the example block (remove `limits.maxDecompositionDepth` at line 103, correct the "values above are the defaults" claim at lines 117-118). This is a documentation bug today regardless of the editor.
- `docs/safety.md`: the local server threat model, its token and Host and Origin rules, and the secret refusal.
- `docs/operations-and-recovery.md`: backup file location, conflict behavior, and the atomic write.
- `docs/architecture.md`: the new port, adapter, and server components.
- `docs/development.md`: UI build steps and how the JSON Schema is generated and checked.
- `CHANGELOG.md`: the command surface change, and the output change if any.
- Root `README.md`: no contracts, a pointer only.

## Risks

- Comment loss or reflow: eemeli's comment handling is "not completely stable" for trailing comments (https://eemeli.org/yaml/v2/). Mitigate with golden tests and a round-trip check before writing.
- Parser disagreement: the editor using `yaml` while the CLI uses `Bun.YAML` could accept files the CLI rejects. Mitigate by testing both on the same fixtures.
- Refinements missing from the JSON Schema: intellisense will not flag duplicate repos or label clashes. Mitigate by running the full validator on every change.
- Archived raw-editor package: `@codemirror/lang-yaml` is archived (https://github.com/codemirror/lang-yaml). Do not adopt it without checking its replacement.
- Bundle size: Monaco is large. Lazy-load and measure.
- Stale editor vs. disk: hash checks prevent silent overwrite, but a long-open editor still shows stale data until reload.
- DNS rebinding and CSRF on a local write server: a missed Host or Origin check lets a web page rewrite the user's config (which includes `workspace`, which Ralphie deletes). Treat the Host and Origin checks as blocking requirements.
- `workspace` deletion: the config can point `workspace` at a directory Ralphie deletes (`docs/configuration.md:126`). The editor should warn when `workspace` changes, and should not offer a path picker that can select arbitrary directories without a warning.
- Mid-run edits: with per-issue reload, different issues in one run can use different configs. Each issue's record should show which config it ran with, or users will not know which settings were active.

## Decisions (2026-10-13)

1. **Add the `yaml` npm dependency** for comment-preserving writes. Its license and maintenance are still to verify.
2. **Raw editor: Monaco plus monaco-yaml.** CodeMirror's YAML package repository is archived.
3. **Form library: TanStack Form.** It natively accepts any Standard Schema validator and lists Zod among them, so a zod schema goes straight into `validators` with no resolver. Its docs advise using the latest schema-library versions, because older ones may lack Standard Schema support ([TanStack Form validation guide](https://tanstack.com/form/latest/docs/framework/react/guides/validation)).
4. **Saving is allowed while a run is active.** Issues already in flight keep the config they started with. The next issue a run picks up uses the saved config. This changes current behavior: today the whole run uses the snapshot resolved at startup (`src/command.ts:607`), which also feeds the startup harness checks, the run-history layout, the progress coordinator and the runtime's skill settings (`src/command.ts:611-640`). Two things need design before implementation:
   - **Run-scoped vs issue-scoped keys.** Keys that shape the run itself (for example `repos`, intake, skills, run history, and the progress output) cannot change between issues. Keys that shape a single issue's sessions (`harnesses`, `roles`, `limits`, per-repo `verify`) can. The editor must show which keys apply from the next issue and which only from the next run.
   - **Validation on pickup.** The new config is resolved when an issue is picked up. If it is invalid, or names a harness that has not passed the startup checks, the run needs a defined fallback: keep the previous snapshot and report it, or halt.

## Open questions

1. Should `ralphie init` write the `yaml-language-server` modeline pointing at a published `config.schema.json`? That adds a published artifact.
2. Should the editor offer a `harnesses.<name>.experimental` toggle for OpenCode, or only show the error?
3. Is `reviewer` shown as a role in the UI or as an alias? Recommendation: alias, with help text.
4. Which token lifetime and rotation for the local server? Per launch is the recommendation.

## Sources

- zod JSON Schema: https://zod.dev/json-schema
- Bun YAML: https://bun.com/docs/runtime/yaml ; https://bun.com/reference/bun/YAML/stringify
- eemeli yaml: https://eemeli.org/yaml/v2/
- js-yaml: https://github.com/nodeca/js-yaml
- React Hook Form resolver: https://react-hook-form.com/docs/useform#resolver ; https://github.com/react-hook-form/resolvers
- TanStack Form validation: https://tanstack.com/form/latest/docs/framework/react/guides/validation
- shadcn/ui form: https://ui.shadcn.com/docs/components/radix/form
- monaco-yaml: https://github.com/remcohaszing/monaco-yaml
- CodeMirror YAML: https://github.com/codemirror/lang-yaml
- YAML language server: https://github.com/redhat-developer/yaml-language-server
- VS Code settings: https://code.visualstudio.com/docs/getstarted/settings
- Jupyter Server security: https://jupyter-server.readthedocs.io/en/latest/operators/security.html
- OWASP CSRF prevention: https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
- Vite server options (DNS rebinding, CORS, localhost binding): https://vite.dev/config/server-options
- Node.js fs: https://nodejs.org/api/fs.html (only `FileHandle.sync` text retrieved; `rename` and `wx` text not retrieved)
