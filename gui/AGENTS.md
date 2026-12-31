# OpenCodex GUI — agent rules

This file applies to `gui/` and inherits the repository-wide rules in `/AGENTS.md`.

## Ownership and generated output

- `gui/` is the React + Vite dashboard.
- `gui/dist/` is generated packaged output. Do not edit it by hand.
- Use the existing component, state, routing, styling, and data-access patterns before introducing a new abstraction.
- Keep dashboard behavior aligned with the management API and provider configuration model.
- `gui/design-system/` is the token and component contract for `src/styles.css` and `src/ui.tsx`; read it before adding a visual value or a shared component, and update it in the same change when a token moves.

## Text and i18n

- **No hardcoded visible UI text** in `src/pages`, `src/components`, `src/App.tsx`, or `src/ui.tsx`.
- Every new user-facing string goes into **all** locales. The strings are in
  `src/i18n/locales/{locale}/{domain}.ts`, and English is the source of truth for `TKey`:
  - Put the key in the domain module of its prefix. `scripts/lib/i18n-domains.ts` lists the prefixes, and a
    new prefix needs a line there.
  - `src/i18n/{locale}.ts` only assembles the modules and the shared copy tables. Import a catalog from it,
    and write no string in it.
  - `bun run check:i18n --fix-layout` (from the repository root) moves misplaced keys, sorts every locale in
    English order and rewrites the assembling files. `bun run check:i18n` fails while something is misplaced
    or a file under `src/i18n/` is over 48 KiB. Split such a file by topic.
  - `bun run check:i18n --compare-ref origin/dev` proves that a move changed no key and no value. It does not
    compare code that formats texts, such as `interpolate`, and it runs the locale modules and the loader of that ref.
  - When adding a language, also add it to `GUI_LOCALES` in `scripts/lib/i18n-layout.ts` and wire it in
    `src/i18n/translation-context.ts`, `loader.ts` and `catalogs.ts`.
- Render copy with `useT()` / `t("key")` or `<Trans k="key" cmd="..." />` for `{cmd}` chips.
- **Allowed literals without i18n keys** (see `.eslint/i18n-allowlist.ts`):
  - **Company / product names** (e.g. OpenAI, Anthropic, GitHub, Codex).
  - **Model identifiers** from APIs/catalogs (e.g. `gpt-4o`, `deepseek-v4-flash-free`) when displaying provider data, not labels like "Default model".
  - **Technical / machine text** — do **not** put these in locale files:
    - CLI/shell samples (`curl …`, `export VAR=…`, `ocx claude`)
    - Content inside `<pre>` / `<code>`
    - HTTP headers, env var names, protocol field dumps (`model=…`, `thinking`)
    - Units/abbreviations next to numbers (`ms`, `k`, `1M`, cache `c`/`w`)
    - URLs / localhost endpoints, adapter ids (`oauth`, `passthrough`, npm channels)
  - Preserve meaningful `# …` comments inside shell samples shown in the UI. These are part of the sample.
- Run `bun run lint:i18n` after UI copy changes; fix real violations before committing. If a hit is technical, extend the allowlist or put the string in `<pre>`/`<code>` — do not invent nonsense translation keys.

## Implementation rules

- Cap production TS, JS and TSX files at 500 SLOC, CSS at 800 lines and functions at 200 code lines and 40 cyclomatic branches.
- Default to no code comments. Explain necessary constraints in at most 4 lines. Follow [comment discipline](../AGENTS.md#comment-discipline) for protected annotations and prohibited filler.
- Default to 0 new tests. Follow the [two-edit rule](../AGENTS.md#test-discipline) and keep test files within 800 raw lines.
- Use a shared DOM harness for setup and teardown. Exercise user interactions and assert accessible output or state. Do not scrape static markup or assert classes or styles.
- Preserve accessibility: keyboard operation, labels, focus behavior, semantic controls, and readable validation errors.
- No native `<select>`: use `Select` from `src/ui.tsx` (extend it there if it lacks something). Every text-like `<input>` and `<textarea>` carries a `className` (`input` or v2 classes). Unstyled browser controls are unreadable in dark mode; `tests/form-controls-rule.test.ts` enforces both.
- Do not introduce a dependency for behavior already provided by the current stack or a small local implementation.
- Dependency changes require explicit security review.
- Update `docs-site/` when dashboard behavior, setup, or configuration changes for users.

## Replacement cutover

The rules in [`/AGENTS.md`](../AGENTS.md#replacement-cutover) apply. In `gui/` they mean:

- Every file under `src/` is reachable from `src/main.tsx`. `bun run check:arch` at the repository root checks this.
- A new shared component or hook is rendered by a live page of the current dashboard in the same pull request, and that page is in the screenshots.
- A shared component replaces the local copies in the same pull request, and their styles and locale keys go with them.
- A call to a new management route ships with the route. A route that loses its last dashboard caller is removed, or its remaining consumer is named in `src/server/management/route-registry.ts`.

## Failure mode

Hardcoding English (or German) in JSX to “fix” a bad translation is **not** allowed. Add or fix the key in all locale files instead.

## Required validation

Use proportional validation during implementation.

For a scoped local GUI change:

- Run the smallest focused test file(s) that directly cover the changed behavior.
- Run `bun run doctor:gui` from the repository root. Check the comparison base in `gui/package.json` first. If it still names a retired branch, report the check as blocked.
- If visible UI copy or locale keys changed, run `bun run lint:i18n`.
- Run `bun run build` once before claiming the GUI change is complete. This is the browser/bundler validation gate.
- Stop when those checks pass. Do not expand into adjacent test suites, unrelated component tests, cleanup, or additional verification unless a failure, ambiguous result, or changed shared dependency gives a concrete reason.

Before creating or updating a PR as review-ready, or when the user explicitly asks for full GUI validation, run:

```
cd gui
bun test tests
bun run lint
bun run build
```

After any UI-copy or locale change, also run:

```
cd gui
bun run lint:i18n
```

Do not rerun an already-passing check on unchanged code unless a later change can affect what that check proved.
