# Source runtime instructions

This file applies to `src/` and inherits the repository-wide rules in `/AGENTS.md`.

## Runtime and module rules

- `src/` is Bun-native TypeScript in strict mode and uses ES modules only.
- Do not assume a separate server compilation step.
- Prefer Bun and Web-platform APIs. Introduce a Node-only runtime dependency only when the task explicitly requires compatibility code and the owning module already has that role.
- Preserve external package exports and configuration contracts unless the task explicitly changes them.
- Delete unused internal exports in the same PR. Do not introduce import cycles or one-line re-export shims outside index files.
- Read the applicable documents in `structure/` before changing shared routing, adapters, transports, sidecars, authentication, configuration, or server architecture. Review every document mapped to the changed area in [`structure/INDEX.md`](../structure/INDEX.md). Apply the [ownership rules](../structure/AGENTS.md#the-source-to-doc-map) to decide which documents need edits in the same change.

## Implementation rules

- Follow the existing subsystem boundaries and naming patterns.
- Cap production files at 500 SLOC and functions at 200 code lines and 40 cyclomatic branches.
- Name modules for their responsibility. Do not add `helpers.ts`, `utils.ts`, `misc.ts` or `common.ts`.
- Default to no comments. Explain a necessary constraint in at most 4 lines and preserve [required annotations](../AGENTS.md#comment-discipline).
- Do not combine unrelated responsibilities to avoid creating another large shared module.
- Handle asynchronous failures at request, transport, and sidecar boundaries. Optional integrations must degrade through the existing failure representation rather than crash the request path.
- Provider catalog metadata belongs in the canonical provider registry and derivation flow. Do not duplicate provider facts across independent pickers or seeds.
- Adapter changes must preserve the internal event contract, streaming behavior, tool calls, cancellation, error mapping, and image handling relevant to that adapter.
- Authentication, OAuth, token, credential, management API, and CORS changes are security-boundary changes.

## Replacement cutover

The rules in [`/AGENTS.md`](../AGENTS.md#replacement-cutover) apply. In `src/` they mean:

- Every module is reachable from `scripts/arch/entrypoints.json`. An import from a test does not count. `bun run check:arch` checks this.
- A shared helper replaces the local copies in the same pull request. Do not add the helper and leave the copies for later.
- A new management route has a live caller in the GUI, the CLI or the desktop app. If only something outside this repository calls it, name that consumer in the route's entry in `src/server/management/route-registry.ts`.
- A compatibility alias or flag states its removal version beside the code.

## Tests and validation

- Apply [test discipline](../AGENTS.md#test-discipline) and prefer extending an existing subsystem test.
- Run the relevant `bun test tests/<domain>/<name>.test.ts` and `bun run typecheck`. Run `bun run lint:root` as described in [root validation](../AGENTS.md#commands).
- If the change set is broader than one file, run `bun run test:changed` instead of the full suite.
- Run `bun run test` only before marking a PR review-ready, or when the user explicitly asks for the full suite.
- For logging, requests, credentials, account data, or fixtures, also run `bun run privacy:scan`.
- Update `docs-site/` when the change affects user-visible behavior or configuration.
