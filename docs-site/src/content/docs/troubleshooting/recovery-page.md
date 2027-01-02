---
title: Standalone Recovery Page (/recovery)
description: How to use the self-contained /recovery page when the dashboard bundle is missing, config.json is damaged, or OpenCodex is running in safe mode.
---

OpenCodex serves a self-contained recovery page at `/recovery` on the proxy's local HTTP listener (by default `http://127.0.0.1:10100/recovery`).

The page renders with inline CSS and minimal inline JavaScript, makes zero external network requests, and does not depend on `gui/dist`, React, `config.json`, or `ocx.db`. It remains available when the dashboard build is deleted, when `config.json` is truncated or corrupted, or when the proxy is running in safe mode (`OCX_SAFE_MODE=1`).

## Language and No-JavaScript Behavior

- The page selects its display language directly from the browser's `Accept-Language` header across all 12 supported locales (`en`, `de`, `fr`, `ko`, `zh`, `zh-TW`, `ru`, `ja`, `tr`, `vi`, `pt`, `es`), falling back to English without reading `config.json`.
- Every response sets a fresh per-request cryptographic Content Security Policy `nonce` (`default-src 'none'`, `script-src 'nonce-...'`, `style-src 'nonce-...'`, `frame-ancestors 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
- If JavaScript is disabled, the runtime version, safe-mode indicator, and CLI recovery commands remain visible in static HTML.

## Security and Loopback Authentication Flow

The `/recovery` surface enforces a strict boundary between read-only diagnostics and interactive recovery actions:

- **Unauthenticated or remote/forwarded access:** Shows only the OpenCodex version, whether safe mode is active, and CLI recovery commands (`ocx status`, `ocx doctor`, `ocx service repair`, `ocx restart`, `ocx integration client history`, `ocx integration client restore --op <op-id>`). No secrets, no filesystem paths, and no mutation controls are emitted.
- **Same-machine loopback requirement:** Interactive unlock, preview, and recovery actions require a direct loopback peer (`127.0.0.1` or `::1`), no reverse-proxy forwarding headers (`X-Forwarded-*`, `Forwarded`, `Tailscale-User-Login`, etc.), a matching loopback `Host`, `Origin`, and `X-OpenCodex-GUI-Origin`, and a valid session CSRF token. Cross-origin preflights (`OPTIONS /recovery*`) and `remembered-admin` sessions are rejected.

When you open `http://127.0.0.1:<port>/recovery` in a local browser, two same-machine unlock paths are available:

1. **Unlock Local Session (standalone loopback bind):** On a default loopback bind (`hostname: "127.0.0.1"` in standalone mode), clicking **Unlock Local Session** requests a short-lived loopback GUI session from same-origin `GET /opencodex-session`, validates it with CSRF against `POST /recovery/preview`, and mounts the full interactive recovery controls (rollback preview, client integration restore, and normal-mode restart).
2. **Unlock with Admin Token (`POST /recovery/unlock`):** On any same-machine loopback connection—including a wildcard (`0.0.0.0`) or `hub` bind—entering the local admin token exchanges it at `POST /recovery/unlock` for an isolated, 5-minute `ocx_recovery_*` session scoped strictly to `/recovery/preview` and `/recovery/action`. This recovery-only token never enters the general `/api/*` session table and cannot access `/api/*` consent-gated endpoints.

## Available Recovery Actions

After unlocking on loopback, interactive actions require checking the explicit confirmation box before execution:

- **Rollback Scope Preview (`POST /recovery/preview`):** Lists the state stores eligible for rollback and the credential stores that are excluded.
- **Client Integration Restore (local loopback GUI session only):** Loads undoable snapshots from `GET /api/client-integrations/journal`, previews a restore via `POST /api/client-integrations/restore/preview`, and applies it via `POST /api/client-integrations/restore`. When unlocked with an admin token (`recovery-only` scope), client integration restore controls are omitted; use a local loopback browser session or run `ocx integration client history` and `ocx integration client restore --op <op-id>` in a terminal.
- **Normal-Mode Restart (`POST /recovery/action`):** Clears `OCX_SAFE_MODE` and drains active requests before restarting the proxy into normal mode through the same restart hook used by `POST /api/system/restart`.

## Credential Exclusions

Rollback **never** rolls back credentials or login files. The following files are explicitly excluded from rollback and must remain managed separately:

- `auth.json`
- `codex-accounts.json`
- `admin-api-token`
- `service-api-token`
- `dashboard-sessions.json`
- `child/link-key`

Interactive restore and restart actions on `/recovery` require explicit operator confirmation acknowledging that credentials and login files are not rolled back.
