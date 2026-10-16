# Research: yaml package, parser agreement, Monaco bundling

Research date: 2026-10-13. Ticket: https://github.com/beremaran/ralphie/issues/794 (child of the wayfinder map #779). Scope: answer the four questions in the ticket for the config editor described in `docs/research/ralphie-config-editor.md` (Decisions 1-2, Risks). Ralphie code facts are cited as `path:line` on the `web-ui` branch. External facts are cited with URLs. Empirical results come from scratch projects under `/tmp` that were deleted afterwards; the test method is described so the numbers can be reproduced.

## Versions used

| Package | Version | Source |
| --- | --- | --- |
| `yaml` (eemeli) | 2.9.1 (latest); 3.0.0-2 is the `next` tag | npm registry |
| `monaco-editor` | 0.55.1 (the version that works, see below); 0.56.0 and 0.57.0 (latest, both fail) | npm registry |
| `monaco-yaml` | 5.5.1 (latest) | npm registry |
| `monaco-worker-manager` | 2.0.1 (transitive dependency of monaco-yaml) | npm registry |
| `zod` | 4.4.3 (pinned in Ralphie's `bun.lock`) | `bun.lock` on `web-ui` |
| Bun | 1.3.14 (macOS arm64) | `bun --version` |

## Summary

1. **`yaml` is safe to add.** ISC license, one maintainer (eemeli), stable 2.x line with releases roughly every one to three months through 2026. Pin `yaml@2.9.1` exactly. The 3.0.0 line is still on the `next` tag as a prerelease, so do not take it. Confirms Decision 1.
2. **Bun and `yaml` agree on the values Ralphie's config actually uses.** Booleans, `yes/no/on/off`, null spellings, octal `010`, quoted and unquoted `owner/repo` keys, flow sequences (`verify: [bun test]`), block scalars, and all three `ralphie init` starter variants parse to identical values. Eight edge cases disagree (table in section 2). Three matter for Ralphie: a BOM-prefixed file is **rejected** by today's Bun-based loader, duplicate keys and tab indentation are **accepted silently** by Bun, and `<<` merge keys resolve in Bun but not in `yaml`'s 1.2 default.
3. **The `yaml` Document API preserves comments well, with four specific exceptions you must handle before saving.** (a) A commented-out line indented inside a map (the starter's `  # reviewer: codex`) causes the column-0 comment blocks after it to be re-indented on every save, even a no-op. (b) Two spaces before an inline comment collapse to one on any edited map. (c) Flow sequences gain inner padding unless `flowCollectionPadding: false`. (d) CRLF line endings become LF. Deleting a key also deletes its trailing comment. Golden tests and a diff preview catch these; moving the reviewer line to column 0 fixes (a).
4. **Pin `monaco-editor@0.55.1`, not the latest.** `monaco-yaml@5.5.1` imports `monaco-editor/esm/vs/editor/editor.worker.js` through `monaco-worker-manager`. monaco-editor 0.56.0 changed its `exports` map, and that import no longer resolves: the build fails with `Could not resolve`. monaco-yaml's peer range (`monaco-editor >=0.36`) does not express this, so the pin has to be explicit.
5. **Worker serving under `Bun.build` needs a manual step.** `Bun.build` (API and CLI, `splitting: true`, `target: "browser"`) emits the worker entry files, but it does **not** rewrite `new URL("./x.ts", import.meta.url)` to the emitted `x.js`. The working layout puts the app and two shim entry files at one flat root and references the emitted names (`./yaml.worker.js`, `./editor.worker.js`). Every worker reference in the output then resolves to an emitted file. Browser execution of the workers was not tested.

## 1. The `yaml` package: license, maintenance, cadence

- **License:** ISC. The `LICENSE` file in `eemeli/yaml` is the ISC text ("Permission to use, copy, modify, and/or distribute this software for any purpose..."). Source: https://github.com/eemeli/yaml/blob/main/LICENSE ; npm metadata reports `license: ISC`.
- **Maintainer:** one maintainer on npm (`eemeli <eemeli@gmail.com>`). Source: `npm view yaml`; repository https://github.com/eemeli/yaml.
- **Release history (npm `time` field):**
  - 2.8.0 2025-05-15; 2.8.1 2025-08-05; 2.8.2 2025-11-30
  - 2.8.3 2026-03-21; 2.8.4 2026-05-02; 2.9.0 2026-05-11; 2.9.1 2026-09-11 (latest)
  - 3.0.0-0 2026-02-13; 3.0.0-1 2026-05-02; 3.0.0-2 2026-09-11 (`next` tag, prerelease)
- **Versioning promise:** breaking changes to documented APIs are semver-major; undocumented internals may change in minor versions (https://github.com/eemeli/yaml README, "For the purposes of versioning").
- **Engines:** `node >= 14.6`; the README states it "has no external dependencies and runs on Node.js as well as modern browsers."
- **Install advice:** the README recommends `npm install --save-exact yaml@next`. Ralphie should not follow `@next` while 3.0.0 is a prerelease. Use `bun add --exact yaml@2.9.1`.
- **Stability caveat (primary source):** the documentation says "the library's comment handling is not completely stable, in particular for trailing comments. When creating, writing, and then reading a YAML file, comments may sometimes be associated with a different node." Source: https://eemeli.org/yaml/v2/ (Comments section). Section 3 confirms this happens in practice.

## 2. Parser agreement: `Bun.YAML.parse` vs `yaml`

### What Bun claims

Bun's docs say its parser "supports the YAML 1.2 specification" and "passes the official YAML test suite." Source: https://bun.com/docs/runtime/yaml (Conformance and Supported YAML Features sections). The docs do not mention merge keys or duplicate-key handling.

### Method

32 inputs parsed with `Bun.YAML.parse` and with `yaml`'s `parseDocument` in 1.2 mode (the library default) and 1.1 mode. The inputs were 29 edge cases plus the three `ralphie init` starter variants rendered from `renderInitConfig` (`src/config/init.ts:44-65` on `web-ui`) with detected harnesses `[claude, codex]`, `[claude]` and `[codex]`. Two results count as agreement: identical values, or both parsers rejecting the input.

### Results

**Agreement (values identical in Bun and `yaml` 1.2):**

- Booleans: `yes`, `no`, `on`, `off`, `y`, `n` stay **strings** in both. `true`, `True`, `TRUE`, `false`, `FALSE` are booleans in both. (In `yaml`'s 1.1 mode `yes/no/on/off` become booleans, so 1.1 is not what Ralphie's CLI uses.)
- Null: `~`, `null`, `Null`, and an empty value are `null` in both.
- Numbers: `010` is 10 and `0o10` is 8 in both; `0x1F` is 31; `1e3` is 1000; `.inf`, `-.Inf`, `.NaN` parse as in 1.2; `1_000` and `1:20` stay strings in both.
- Timestamps: `2026-01-01` stays a string in both (1.1 would make a Date).
- Keys: quoted `"owner/repo":` and `'other/repo':` work; unquoted `owner/repo:` works; `on:` and `off:` stay strings.
- Flow sequences (`verify: [bun test, bun run check]`), block scalars, `\u` escapes, CRLF input, a top-level list, integer keys, and an empty file or comment-only file (both `null`).
- The three `ralphie init` starter renders parse to `{"roles":{"default":"<primary>"}}` in both parsers. The full zod schema was not run on them; by inspection `roles.default` takes a harness name, which the starter provides (`src/config/settings.ts:182-189` is the strict top-level schema).

**Disagreement (8 inputs):**

| Input | Bun.YAML.parse | yaml 1.2 (default) | yaml 1.2 with `merge: true` | Ralphie impact |
| --- | --- | --- | --- | --- |
| `<<: *alias` merge key | Resolves the merge | Literal key `"<<"` | Resolves the merge, same values as Bun (checked ignoring key order) | Editor needs `merge: true` to agree with the CLI |
| `key: a` then `key: b` in one map | Last wins, silently: `{"default":"codex"}` | Error: "Map keys must be unique" | (not checked) | Zod sees no duplicate. Editor refuses a file the CLI accepts |
| Two YAML documents (`---`) | Array of two objects | Error: "multiple documents" | Error | Zod rejects an array top-level, so both reject in effect |
| Tab used for indentation | Accepted: `a:\n\tb: 1` gives `{"a":null,"b":1}` | Error: "Tabs are not allowed as indentation" | Error | Bun accepts invalid YAML. The docs' conformance claim does not match this |
| UTF-8 BOM at file start | Keeps `\uFEFF` in the first key | Strips it | Strips it | **See below: Ralphie's CLI rejects a BOM-prefixed file** |
| `!!int '7'` (quoted, explicit tag) | String `"7"` | Number `7` | Number `7` | Typed fields differ; no Ralphie key uses tags today |
| `!!binary aGVsbG8=` | Base64 string | `Buffer` object | (not checked) | No Ralphie key uses binary |

Also observed: `plain: value: with colon` is rejected by both parsers (messages differ, which the check treats as agreement).

### BOM check through the real schema

A minimal strict zod schema (`z.strictObject`, the same pattern as `src/config/settings.ts`) run on `Bun.YAML.parse` output gives:

- `\uFEFFdefaultOwner: acme`: Bun + zod reports `Unrecognized key: "\uFEFFdefaultOwner"`. yaml + zod accepts it.

So a config saved with a byte-order mark (common from some Windows editors) is rejected by the current `ralphie` CLI with an unhelpful message. This is a CLI bug independent of the editor. Filing it is out of scope for this ticket.

### Implications and recommendation

1. The editor parses with `yaml` using `{ version: "1.2", merge: true }` and the default `uniqueKeys: true`, so `<<` merges resolve as they do in Bun.
2. The editor strips a leading BOM before parsing and rewrites without it on save. That keeps the CLI's behavior unchanged, while the editor stops adding the problem.
3. The editor will refuse files with duplicate keys or tab indentation that the CLI accepts. That direction is safe (the editor cannot save a file the CLI would parse differently). A follow-up CLI change would be to make Bun-based loading reject duplicates and tabs too; this ticket does not change the CLI.
4. Round-trip agreement after an editor save was not tested. Re-parse the written text with both parsers as a golden check.

## 3. Comment preservation on the `ralphie init` starter

### Method

The starter from `renderInitConfig(["claude", "codex"])` (`src/config/init.ts:44-65` on `web-ui`) was parsed with `parseDocument` and written with `doc.toString()`, both as a no-op and after `setIn` / `deleteIn` / `add` edits. Each output was diffed against the source.

### Results

| Case | Outcome |
| --- | --- |
| No-op round trip of the starter as rendered | **Not identical.** The two comment blocks after `roles:` (`# Per-harness model...` and `# Settings for one repository...`) are indented by two spaces, so they now sit inside the `roles` map. Cause: the indented `  # reviewer: codex` line inside `roles:`. |
| Same starter, `roles.default` set to `codex` | Value changes. The same two comment blocks are re-indented as above. |
| Same starter with `  # reviewer: codex` moved to column 0 | Edit keeps all comments at column 0. No-op adds one blank line after the `# reviewer` line; nothing else changes. |
| Add `roles.implementer` | New line added; comments stay put (except the re-indent above). |
| Add a new top-level `harnesses:` map | Map appended after the trailing comment block, which stays in place. |
| Delete `harnesses.claude.model` (which had `# pinned for CI` on its line) | The trailing comment is deleted with the key. Expected, but it must appear in the diff preview. |
| Change a value that has a trailing comment (`approval: safe  # or yolo...`) | The comment is kept, but the two spaces before `#` become one. The same happens on untouched lines of an edited map. |
| Extend `verify: [bun test]  # keep fast` | Output is `verify: [ bun test, bun run lint ] # keep fast`. The flow padding is added. Fixed by `flowCollectionPadding: false`, which gives `[bun test, bun run lint]` (checked). |
| Extend a block sequence with comments between items | Comments kept; one-space `#` spacing applies as above. |
| Input with CRLF line endings | Output is LF throughout. The `toString()` API has no line-ending option. |
| Add a document-level comment (`commentBefore`) | Works. |

Primary-source support for the re-association behavior: https://eemeli.org/yaml/v2/ (Comments section) says comments "may sometimes be associated with a different node." The re-indent is that effect.

### Recommendation

1. **Change the starter in `src/config/init.ts`** so the commented reviewer line is at column 0: `# reviewer: codex`, not `  # reviewer: codex`. This is an output-shape change for `ralphie init`, so it belongs in `CHANGELOG.md` per `AGENTS.md`.
2. The editor's save path calls `doc.toString({ flowCollectionPadding: false })`, restores CRLF if the source had it, and restores the file's original trailing whitespace on comment lines where it can.
3. The diff preview lists deleted comments explicitly.
4. Golden tests cover: the starter (before and after the change above), an edit of each kind in the table, CRLF, and BOM.
5. An untested alternative for later: splice only the changed scalar's source range into the original text. That would avoid all re-serialization. The Document API exposes source ranges, but I did not build or measure that path.

## 4. Monaco and monaco-yaml: versions and worker serving

### Versions

- `monaco-yaml@5.5.1` (MIT, `LICENSE.md` reads "The MIT License (MIT)"; one maintainer, Remco Haszing). Published 2026-06-03; 5.5.0 2026-05-09; 5.4.1 2026-02-12. Peer dependency `monaco-editor >=0.36`. Dependencies include `yaml ^2.0.0` and `prettier ^3.0.0` (npm `dependencies`). The install has one copy of `yaml`, 2.9.1, so monaco-yaml shares Ralphie's pinned version.
- `monaco-editor` (MIT, Microsoft). 0.55.1 works with monaco-yaml 5.5.1 (below). 0.56.0 (published 2026-07-20) and 0.57.0 (2026-09-24) do not.
- `monaco-worker-manager@2.0.1` (MIT, peer `monaco-editor >=0.30.0`) is the transitive dependency that imports the editor worker. Its `worker.js` line 1 is `import { initialize as initializeWorker } from 'monaco-editor/esm/vs/editor/editor.worker.js';`

### Why 0.56 breaks

The `exports` field of `monaco-editor` changed between releases (npm registry, `exports` field):

- 0.55.1: `"./*": "./*"`. The deep path `esm/vs/editor/editor.worker.js` resolves.
- 0.56.0 and 0.57.0: `"./*": "./esm/vs/*.js"` and `"./*.js": "./esm/vs/*.js"`. The same deep path maps to a non-existent file.

Verified with `Bun.build` against each version:

- monaco-editor 0.55.1: build succeeds.
- monaco-editor 0.56.0: fails with `error: Could not resolve: "monaco-editor/esm/vs/editor/editor.worker.js"` at `monaco-worker-manager/worker.js:1`.
- monaco-editor 0.57.0: same failure.

**Recommendation:** pin `monaco-editor` to exactly `0.55.1`, and pin `monaco-yaml` to exactly `5.5.1`, with a comment in `package.json` that gives the reason. Re-test before moving either. The monaco-yaml README's own version statement does not mention this (https://github.com/remcohaszing/monaco-yaml).

### Worker serving under `Bun.build`

Test layout (all files in a scratch directory under `/tmp`):

- `app.ts`: sets `globalThis.MonacoEnvironment.getWorker`, calls `configureMonacoYaml(monaco, {...})`, creates the editor. `getWorker` returns `new Worker(new URL("./yaml.worker.js", import.meta.url), { type: "module" })` for the `yaml` label and `new Worker(new URL("./editor.worker.js", import.meta.url), { type: "module" })` otherwise.
- `yaml.worker.ts`: `import "monaco-yaml/yaml.worker.js";`
- `editor.worker.ts`: `import "monaco-editor/esm/vs/editor/editor.worker.js";`
- `Bun.build({ entrypoints: [app, yaml.worker, editor.worker], root: <src>, outdir, target: "browser", format: "esm", splitting: true })`.

Results:

- **Success.** Outputs are flat at the output root: `app.js`, `yaml.worker.js`, `editor.worker.js` (85 bytes, a stub that imports shared chunks), and shared `chunk-*.js` files.
- **Worker references resolve.** Every `new URL("./...")` in `app.js` names a file that exists in the output. Checked with a script.
- **Bundling without the flat layout does not work.** With `app.ts` at `src/` and the worker sources in subfolders, the output placed files under a subdirectory, and the references in `app.js` still pointed at the source names (`./yaml.worker.ts`, and the bare specifier `monaco-editor/esm/vs/editor/editor.worker.js`). Those names do not exist in the served directory. Same with `bun build` CLI: the emitted file is `w.js` but the reference stays `./w.ts`.
- **Bare-specifier worker URLs are not rewritten** either. The shim entry files are needed.
- **Sizes (minified, from the final run):** `app.js` 107,586 bytes; `yaml.worker.js` 747,226 bytes (includes Prettier, because monaco-yaml's `format` option defaults to `true`; setting `format: false` should shrink it, not measured); all top-level JS 5,060,121 bytes including shared Monaco chunks. The first build also emitted `app.css` (338,676 bytes) that the page must load.
- **Not verified:** that the workers actually start in a browser, and that webpack or Vite behave the same. Browser execution was not run. The monaco-yaml README lists Vite-specific workarounds (https://github.com/remcohaszing/monaco-yaml, "Why doesn't it work with Vite?"), and the shim approach above is the same idea.
- **Serving rule:** a worker script must be same-origin with the page. The local Ralphie server must serve the built `dist/` files itself. This matches the "no CDN" requirement in the ticket.

## Decisions and changes to the config-editor research

- **Decision 1 (add `yaml`):** confirmed. Pin `yaml@2.9.1` exactly. The `next` tag is a prerelease.
- **Decision 2 (Monaco plus monaco-yaml):** confirmed with pins: `monaco-editor@0.55.1` (exact), `monaco-yaml@5.5.1` (exact). Both are MIT.
- **New, from this research:** parse the editor's input with `{ version: "1.2", merge: true }`; strip a leading BOM; keep `uniqueKeys` on. Save with `flowCollectionPadding: false` and CRLF restoration; move the starter's reviewer line to column 0 (`ralphie init` output changes, so a `CHANGELOG.md` entry is needed).
- **New, for a separate CLI issue:** `Bun.YAML.parse`-based loading rejects BOM-prefixed files and accepts duplicate keys and tab indentation silently. Track separately.

## Risks

- **Comment re-association on save** (section 3). Mitigate with the starter change, golden tests, and a diff preview.
- **Monaco version drift.** Any `monaco-editor` upgrade past 0.55.x will break the worker import until monaco-worker-manager or monaco-yaml changes. Mitigate with the exact pin and a build test in CI.
- **Parser disagreement in the other direction.** The CLI accepts duplicates and tabs that `yaml` rejects. Mitigate as described in section 2.
- **Worker serving is hand-wired.** The shim entries and flat layout are required for `Bun.build`. Mitigate with a build test that checks every worker reference in `app.js` exists in `dist/`.
- **Bundle size.** About 5 MB of minified JavaScript before compression (section 4). Lazy-load the editor route and measure the gzipped size before committing.

## Open questions

1. Should the CLI's loader be changed to reject duplicate keys and tab indentation, to match `yaml`? That is a behavior change for existing users, so it needs a changelog entry.
2. Should `format: false` be set on monaco-yaml to drop Prettier from the worker? Needs a size measurement and a check that formatting is not a feature the editor needs.
3. Does the monaco-worker-manager import break under webpack or Vite too, or only under exports-aware resolvers? Not tested.

## Sources

- npm registry metadata (`npm view yaml`, `npm view monaco-editor`, `npm view monaco-yaml`, `npm view monaco-editor@<version> exports`, `npm view monaco-yaml@5.5.1 peerDependencies dependencies`): https://www.npmjs.com/package/yaml ; https://www.npmjs.com/package/monaco-editor ; https://www.npmjs.com/package/monaco-yaml
- `yaml` license and README: https://github.com/eemeli/yaml/blob/main/LICENSE ; https://github.com/eemeli/yaml
- `yaml` documentation (merge keys, `uniqueKeys`, default version, comment stability): https://eemeli.org/yaml/v2/
- Bun YAML documentation (YAML 1.2 claim, conformance, anchors): https://bun.com/docs/runtime/yaml
- monaco-yaml README (worker setup, Vite and webpack notes): https://github.com/remcohaszing/monaco-yaml ; license `LICENSE.md` in the package
- monaco-editor (MIT, `package.json` exports field): https://github.com/microsoft/monaco-editor
- monaco-worker-manager (`worker.js` import line, `package.json` peer dependency): https://github.com/remcohaszing/monaco-worker-manager
- Ralphie code, on branch `web-ui`: `src/config/init.ts:44-65` (starter), `src/config/settings.ts:182-189` (strict schema), `src/config/adapters/yaml-file.ts:22-37` (Bun parse)
