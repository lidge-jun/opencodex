# 030 First evidence for Bun 1.5.0 (2026-12-20)

Checkout `e9659a9ab`, macOS arm64. Bun 1.5.0 is the system binary. 1.4.4 is the npm-pinned one in `node_modules/.bin`.

## Verified so far

| Item | Result |
| --- | --- |
| TLS root store | 118 roots on both versions with identical SHA-256 fingerprints, so the NSS 3.131.1 rationale for 1.4.4 still holds. The only eMudhra entry is `emSign Root CA - G1`. |
| macOS SQLite under 1.5.0 | `sqlite_version()` 3.51.0, the system library. JSON, FTS5, window and math functions, STRICT, WAL, and UPSERT with RETURNING all work in memory. |
| SQLite, affinity, history, log-guard and spend-ledger tests on 1.5.0 | 351 pass, 0 fail across 11 files |
| spawnSync finalizer regression (oven-sh/bun#44581) on 1.5.0 | 2 pass, 0 fail |
| TLS ClientHello tests (#9197 opt-in) on 1.5.0 | 22 pass, 0 fail |
| Docker image | `oven/bun:1.5.0` multi-platform index `sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8` (Docker Hub tag API) |

## Open after the first pass

- oven-sh/bun#51233 applies conditionally to the desktop sidecar, which is a plain `--compile` output combined with
  lipo. The sidecar connects to LAN addresses for a remote hub, a workspace device WebSocket and LAN provider base URLs.
- `src/routing/compatibility/version.ts` reads `src/generated/compatibility-version.json` relative to
  `import.meta.dir`. Whether a 1.5.0 compiled sidecar still embeds it is unproven.
- Windows: `process.exit` after piped output, the `@napi-rs/keyring` native addon, and `bun:ffi` service helpers.
- Multi-statement `exec` in schema setup now stops at the first failure. Current code wraps DDL in transactions,
  but no failure-injection test exists.
