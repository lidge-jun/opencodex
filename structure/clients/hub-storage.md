# Hub Storage, Secret Isolation, and Ownership Reconciliation

`src/hub/` holds the core storage, secret isolation, standalone recovery, and ownership reconciliation
layer for Hub-managed items and client targets.

## Storage schema (`ocx.db` schema version 2)

`native/ocx-store/migrations/ocx/0002_hub.sql` adds two `STRICT` tables to `ocx.db`:

- `hub_item` (`STRICT`): stores canonical non-secret item metadata (`id`, open `kind TEXT` without a
  closed `CHECK`, `name` with `UNIQUE(kind, name)`, `spec_json`, `secret_refs_json`, `content_sha256`,
  `revision`, timestamps, and `updated_by_engine`).
- `hub_target` (`STRICT, WITHOUT ROWID`): stores per-client, per-profile target ownership rows keyed
  by `(item_id, client_id, profile_id)` with `item_id REFERENCES hub_item(id) ON DELETE RESTRICT` and
  a 7-state machine (`absent`, `applied`, `drifted`, `foreign`, `shadowed`, `recovering`, `unsupported`).

Both `native/ocx-store/` (Rust) and `src/state/db/` (TypeScript) share the single SQL migration file
and its LF-normalized SHA-256 checksum in `native/ocx-store/migrations/ocx/manifest.json`.

## Secret isolation (`hub-secrets.json`)

`src/hub/secrets.ts` isolates secret values inside `<OPENCODEX_HOME>/hub-secrets.json` (registered as
`credential` in `src/state/formats.ts` with `0o600` private atomic writes and symlink rejection):

- Every stored secret mints a fresh immutable `hubsec_<32-hex>` reference; existing references are
  never mutated in place.
- Write order: write `hub-secrets.json` first, then commit `hub_item` in `ocx.db`, serialized
  across processes by `hub-secrets.lock.sqlite` so concurrent orphan-secret GC cannot reap an
  in-flight secret before SQLite commit.
- Delete order: commit deletion or rotation in `ocx.db` first, then remove unreferenced secret entries
  from `hub-secrets.json` under the same `hub-secrets.lock.sqlite` lock.
- Startup orphan-secret GC (`gcOrphanHubSecretsForDb`) acquires `hub-secrets.lock.sqlite` around its
  `ocx.db` reference snapshot and `hub-secrets.json` rewrite.
- Missing references fail closed with `HubMissingSecretRefError`; plaintext secrets never enter
  `ocx.db`, `-wal`, database backups, or `integrations/hub-recovery.json`.

## Standalone recovery file and ownership reconciler

- `src/hub/store.ts` provides `BEGIN IMMEDIATE` CRUD over `hub_item` and `hub_target` and blocks
  deleting an item while any target is still enabled, retains a `written_sha256`, or is `applied`,
  `drifted`, or `recovering`.
- `src/hub/recovery-file.ts` writes `integrations/hub-recovery.json` (registered as `authoritative`
  in `src/state/formats.ts`) with target path, key, written hash, and fence marker (zero secrets) so
  standalone recovery works without SQLite.
- `src/hub/reconcile.ts` classifies all 7 ownership states: never claims ownership by name alone
  (`foreign`), binds `written_sha256` strictly to the recorded `(targetPath, targetKey)` so relocating
  an item reconciles old-location cleanup separately without claiming an independent entry at the new
  location, removes or updates only on hash match (`drifted` preserved), detects `AGENTS.override.md`
  shadowing (`shadowed`), and requires an exact SHA-256 plan fingerprint before applying mutations.
- `src/hub/plan-service.ts` derives reconcile inputs from `hub_item`, `hub_target`, and
  `hub-secrets.json` key presence, and applies fingerprinted target state transitions.

## Non-mutating client import, deep-link drafts, and secret-free export

- `src/hub/client-discovery.ts` and `src/hub/import.ts` read existing client MCP, skill, and prompt
  files strictly read-only (0-byte client diff), redact secret values to key names only for UI/CLI
  display (`envKeys`/`headerKeys`), and surface name collisions with field-level redacted diff
  previews (`skip`, `overwrite`, or `error`).
- `src/hub/link-parser.ts` enforces strict `ocx://v1/import?data=<base64url>` validation (`schema=1`,
  `<= 16 KiB` link/decoded payload, `1..8` items, no `enabled` keys, no `${NAME}`/`$NAME`/`%NAME%`
  expansion, no values in `env`/`headers`, no UNC or relative `cwd`, and only `http(s)` URLs without
  userinfo).
- `src/hub/link-draft.ts` holds at most one in-memory draft (never persisted to disk, 10-minute TTL):
  incoming links are rejected while a draft is active without overwriting it, preview performs zero
  file/DB/network writes, confirm requires the exact `previewFingerprint`, and all imported items
  default to `desired=off` across all clients.
- `src/hub/link-export.ts` encodes Hub items into `ocx://v1/import?data=<base64url>` links while
  stripping all secret values and `hubsec_*` references, retaining env/header key names only.

## Management API and CLI surface

- `src/server/management/hub-routes.ts` (lazy-dispatched via `src/server/management/dispatch.ts`,
  registered in `src/server/management/route-registry.ts` and `contracts/management-routes.json` with
  `engine: "ts"`) serves `GET /api/hub/items`, `POST /api/hub/plan`, `POST /api/hub/apply`,
  `POST /api/hub/import`, `DELETE /api/hub/items/{id}`, `POST /api/hub/link/preview`,
  `POST /api/hub/link/confirm`, `DELETE /api/hub/link/draft`, and `GET /api/hub/items/{id}/share`
  under standard management auth (dashboard session + CSRF / admin token) with zero mutating or
  deep-link-accepting `GET` routes.
- `src/cli/client-hub.ts`, `src/cli/client-command.ts`, and `src/cli/capabilities-client.ts` expose
  `ocx client mcp|skill|prompt list|show|add|on|off|remove`, `ocx client import <link>`, and
  `ocx client share <item>`.

Covered by `tests/hub/hub-secrets-isolation.test.ts`, `tests/hub/hub-store-and-recovery.test.ts`,
`tests/hub/hub-reconcile.test.ts`, `tests/hub/hub-client-import.test.ts`,
`tests/hub/hub-link-draft-export.test.ts`, `tests/hub/hub-routes-and-cli.test.ts`,
`tests/state/ocx-db-foundation.test.ts`, `tests/server/management-route-registry.test.ts`,
`tests/ci-workflows/skill-ocx.test.ts`, and `native/ocx-store/tests/hub_migration.rs`.
