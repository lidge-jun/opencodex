# 261217 Per-link Codex authless override for ocx-child links

Status: P (plan), class C4 (link policy, authenticated link endpoint, Child config.toml writes, wire contract).
Base: origin/dev 59db2752c (includes link.ephemeral/1, #9736).

## Goal

A Home keeps its own Codex routing exactly as it is (OpenAI login, codexDesktopAuthless false, syncResumeHistory true,
the history-provider lock) while one ocx-child link at a time can run its Codex without a ChatGPT login:
model_provider = "opencodex" with requires_openai_auth = false, pointed at that Child's loopback relay.

## Invariants

- I1 Home untouched: setting, changing or reading a per-link override never calls applyCodexConfigInjection, never
  writes config.json or the Home's Codex config.toml, and leaves HomeCodexSettingsDocument v1, projectHomeCodexSettings
  and codexSettingsDigest (appliedCodexSettingsDigest) byte-identical. The only file written is links.json.
- I2 Link binding: GET /v1/link-management/codex-routing answers only for the link whose apiKeyId equals the admitted
  link key id (admissibleLinkStore, so an expired lease is refused). Query strings are refused (404); no header, query
  or body can name another link.
- I3 Compatibility: without an override every existing record, document, report and status row is unchanged. An older
  Child never reads the route and reports only appliedCodexSettingsDigest; an older Home answers 404 and the new Child
  treats that as mode default and sends the old five-key report. GET /api/link/status is unchanged unless ?routing=1.
- I4 Child config: authless mode writes only owned, marked keys; never auth.json, never a key or key id in
  config.toml; a user-owned model_provider or [model_providers.opencodex] is refused before any write; a failed apply
  rolls back through the existing attach rollback snapshot / journal; detach restores pre-attach bytes (tier 1) or
  strips exactly the ledgered keys (tier 2).

## Wire contract

Routing document (new, src/link/codex-routing.ts, native/ocx-child/src/codex_settings.rs):

    {"version":1,"mode":"authless"|"default","provider":"opencodex"}

Strict parse: exactly these keys, version 1, mode one of the two, provider exactly "opencodex".

appliedCodexRoutingDigest: lowercase hex SHA-256 of the compact UTF-8 JSON written in this fixed key order:
{"version":1,"mode":<mode>,"provider":"opencodex"}. Two golden digests are pinned in tests (computed outside the code).
It is separate from appliedCodexSettingsDigest, whose payload and value do not change.

Parity report: the Home parser accepts the existing five-key base, the existing extended route-intent set, and either
of those plus "appliedCodexRoutingDigest" (hex64; omitted, never null). ocx-child sends the key only after it read a routing
document from the Home (200); a 404 means an older Home and the report stays five keys.

## Home (TypeScript)

1. src/link/store.ts: LinkRecord.overrides?: { codexDesktopAuthless?: boolean }. Strict parse (object, only that key,
   boolean). Normalized: codexDesktopAuthless true is kept; false or {} is dropped so a record without an authless
   override stays byte-identical to today's. Allowed only on childKind "ephemeral" (ocx-child) records; any other
   record with overrides fails parse.
2. src/link/codex-routing.ts (new): types, projectLinkCodexRouting(record), parseCodexRoutingDocument,
   codexRoutingDigestPayload, codexRoutingDigest. No imports beyond node:crypto and store types.
3. src/link/management-routes.ts: LINK_CODEX_ROUTING_PATH; linkManagementRouteAllowed admits it as GET with no query
   (same rule as codex-settings). The TS Child relay shares this table, which only lets a Child read its own link's
   routing through its own key.
4. src/server/index/link-management.ts: handler for the path: no admittedKeyId -> 403 link_key_required; read
   admissibleLinkStore; exactly one link with apiKeyId === admittedKeyId, else 403 link_mismatch; answer the projected
   document with cache-control no-store; store read failure -> 503 codex_routing_unavailable.
5. src/link/child-parity.ts: accept optional appliedCodexRoutingDigest (see contract); store keeps it;
   LinkChildParityStore.get returns it only when reported (the default row shape is unchanged).
6. Management API (new file src/server/management/link-override-routes.ts, dispatched from link-routes.ts before the
   DELETE matcher): PUT /api/link/{id}/overrides, auth "either", body exactly {codexDesktopAuthless: boolean}. Under
   withConfigMutationLockSync: read store, find id (404 link_not_found), refuse a record that is not childKind
   "ephemeral" (409 override_unsupported), write the record with overrides set or removed. Answer
   {linkId, overrides, codexRouting: {mode, digest}}. No supervisor reload, no listener change, no Codex call, no
   fan-out (catalogFanout stays as configured; the Child applies at its next ocx-child sync). Registered in
   route-registry.ts.
7. POST /api/link/ephemeral accepts an optional "overrides": {"codexDesktopAuthless": true|false} beside the four
   required keys; the new generation's record carries exactly what this issue asked (a replacement does not inherit).
8. Ephemeral lease cap: MAX_EPHEMERAL_LEASES = 32 unexpired leases per Home. planEphemeralIssue refuses a new
   instance (no prior record) beyond it with 409 lease_limit; a newer generation of a leased instance replaces and is
   never refused by the cap. Bounds how many leased Children one Home relays at once.
9. Status: ?routing=1 adds to each ocx-child row codexRouting: {mode, digest, appliedCodexRoutingDigest} (applied null
   until a report carries it). Without the query nothing changes.
10. CLI: ocx link override --link-id <id> --codex-desktop-authless <on|off> [--json];
    ocx link issue --ephemeral ... [--authless]; ocx link status requests routing=1, validates codexRouting strictly,
    and prints "codex routing: authless (applied|pending)" for rows that carry it. Capabilities registry entry and
    skills/ocx surface regenerated.
11. Docs: structure/remote-link.md (new subsection under the ocx-child section), docs-site guide en + es,
    skills/ocx references.

GUI: none in this change (CLI/API first); the dashboard does not request ?routing=1, so it is unaffected.

## ocx-child (Rust)

12. codex_settings.rs: CodexRoutingDocument, CodexRoutingMode {Default, Authless}, strict
    parse_codex_routing_document, codex_routing_digest_payload / codex_routing_digest matching TS byte for byte.
13. cli.rs: fetch_home_routing_doc (GET /v1/link-management/codex-routing, 4 KiB cap): 200 -> parsed (strict, else
    error), 404 -> None (older Home), other -> error (retryable when >= 500 or unreachable). Attach: fetched after the
    settings document, before any write. Sync: same; on a stale sync whose fetch fails retryably it reuses the
    previously applied routing from the routing sidecar (R4). The mode goes into apply_attach_or_sync. No state.json
    field (R6); only a settings-digest change moves lastApplyAt or rolls the relay over (R3). Every parity report
    (attach, restart, sync, relay loop) carries appliedCodexRoutingDigest only when the sidecar's applied is set. ocx-child status --json adds appliedCodexRoutingDigest.
14. journal.rs: apply_attach_or_sync(_with_fault) takes the routing mode and passes it to apply_design_b_config; the
    journal and its sha tracking are reused unchanged; the routing sidecar write order and strip authorization follow R4.
15. toml_surgeon.rs: no ledger field is added (R6). Default mode: today's output byte for byte. Authless mode: the
    block below, no root openai_base_url / experimental_realtime_ws_base_url. Strips and conflicts follow R4/R5:
      # Auto-injected by opencodex (undo: ocx restore)
      model_provider = "opencodex"
    keep model_catalog_json as today, and append
      # Auto-injected by opencodex (undo: ocx restore)
      [model_providers.opencodex]
      name = "OpenCodex"
      base_url = "http://127.0.0.1:<listen port>/v1"
      wire_api = "responses"
      requires_openai_auth = false
16. parity.rs: applied_codex_routing_digest: Option<String> with skip_serializing_if None; validate hex64;
    parse_link_child_parity_report accepts five or six keys.
17. routes.rs: link_management_route_allowed admits GET /v1/link-management/codex-routing with an empty query, matching
    the TS table.
18. relay.rs: the relay loop's parity report includes the routing digest from the sidecar's applied.

## Tests (fail first where they pin new behavior)

TS:
- tests/clients/link-codex-routing.test.ts: projection; strict parse; golden digests; store overrides parse,
  normalization, refusal on non-ephemeral records and unknown keys.
- tests/server/link-codex-routing.test.ts (real hub-link listener, as link-management-relay.test.ts): link A (authless)
  and link B (default); B's key gets default even with a header naming A; ?linkId=A is 404; no key 403; an expired
  lease's key refused; A's key gets authless.
- tests/server/link-override-routes.test.ts: Home config codexDesktopAuthless false + syncResumeHistory true and a
  mocked applyCodexConfigInjection that would answer history_paginated_openai_provider_locked: PUT override on an
  ocx-child link succeeds, the mock is called 0 times, config.json and the Home Codex config.toml bytes and the Home
  settings digest are unchanged; non-ephemeral link 409 override_unsupported; bad body 400; unknown id 404.
- tests/server/link-child-parity.test.ts additions: report with appliedCodexRoutingDigest stored; an old five-key
  report still accepted and leaves routing null; malformed digest 400.
- ephemeral: lease_limit at the cap, replacement allowed at the cap; issue with overrides.
- CLI: override command, issue --authless, status parse with codexRouting.
Rust:
- toml_surgeon unit tests: exact authless block; default output unchanged; refusal for user model_provider ("openai",
  "opencodex", external) and a user [model_providers.opencodex]; mode switch authless -> default -> authless; surgical
  detach strips exactly the owned keys; CRLF/BOM preserved.
- codex_settings: strict routing parse; golden digests identical to TS.
- parity: six-key report round trip; five-key unchanged.
- integration (tests/common mock Home serves routing on demand): authless attach writes the block, creates no
  auth.json, writes no key or key id into config.toml, reports the routing digest; a 404 Home leaves today's config
  and a five-key report; conflict leaves config.toml byte-identical; a fault during apply rolls back; sync to default
  and detach restore the pre-attach bytes.

## Gates

bun run typecheck, bun run privacy:scan, bun run structure:check, bun run skill:surface:check, bun run lint:gui,
bun run test:changed plus the files above and tests/clients/link-ocx-child-*.test.ts; cargo fmt --check, cargo clippy
--all-targets -D warnings, cargo test (native/ocx-child).

## Not in scope / limits

- Full (TypeScript) Children: they keep their own local codexDesktopAuthless; the Home refuses an override on their
  links instead of storing one they would ignore.
- An override applies at the Child's next ocx-child sync (or Sync now for an SSH-planted ocx-child); the Home pushes
  nothing. Status shows the expected and applied routing digests so a pending change is visible.
- Switching a Child from authless back to default removes the owned provider table; Codex threads started under the
  opencodex provider stop appearing in that Child's resume list until authless is set again.
- An older Home refuses links.json holding overrides as an unknown field: clear overrides before a downgrade (same
  rule as leases).


## Audit round 1 folds (independent review verdict FAIL -> amended)

R1 (P1 status leak). LinkChildParityStore.get() keeps its exact current shape. The routing digest is kept in the
same entry but read only through a new accessor appliedRouting(linkId); attachLinkCodexRouting(dto, store, accessor)
adds codexRouting on ?routing=1 only. Test: after a six-key report, GET /api/link/status without ?routing=1 is
byte-identical in keys to today and passes the current strict CLI validator.

R2 (P1 override vs retirement). PUT /api/link/{id}/overrides reserves the link in the Child-ops engine first
(409 link_operation_in_progress), then under the config mutation lock: record must exist (404 link_not_found), must
not be an expired lease (409 lease_expired), must have no retirement receipt (409 link_removal_in_progress), must be
childKind "ephemeral" (409 override_unsupported). Then one store write. Release in finally. No supervisor reload.

R3 (P1 busy sync). A routing-only change never moves lastApplyAt / applied_at_ms and never rolls the ocx-child relay
over: the relay does not read the routing mode; only Codex's config.toml changes. So the scheduler's existing digest
rule (busy sync only when settings digests match) keeps its meaning, and a busy Child's streams are never cut by a
routing change. Codex itself picks the new config up when it next starts (documented). Rust test: a sync that changes
only the routing mode leaves the relay pid, daemonStartedAtMs and lastApplyAt unchanged.

R4 (P1 sync recovery and ownership evidence, consolidated after round 5). No byte restore is ever used for a mode
switch, so a user edit made after a crash is never overwritten. Ownership needs positive evidence, kept in the routing
sidecar <child dir>/codex-routing.json (R6), separate from the digest the Child reports:

    {"schema":"ocx.child.routing/1","linkId":"lnk_...",
     "applied":{"digest":"<hex64>","document":{...}} | null,
     "owned":{"authlessUnit":bool,"rootUrls":bool},
     "pending":null | {"authlessUnit":bool,"rootUrls":bool,"configSha256":"<hex64>"}}

Apply order (attach and every sync that changes what config.toml holds):
1. Prepare in memory: strip what the current claims authorize (below), run every collision and conflict check of R5
   on the result, and compute the next config bytes. Any conflict refuses here, before anything is persisted.
2. Write the sidecar with pending = {next claims, configSha256 = sha256 of the planned config bytes}; applied = null
   when the routing digest changes (unchanged otherwise); owned unchanged.
3. Journal write, catalog/cache writes, config write, state write (today's order).
4. Commit the sidecar: owned = next claims, pending = null, applied = new document and digest.
Strip authorization for an artifact X (root URLs, authless unit):
- owned.X is true: strip under today's rules (root URLs: marker or journaled value; unit: R5 rules).
- else pending.X is true and the current config.toml sha256 equals pending.configSha256 (our planned write landed and
  nothing touched it since): strip.
- else, if X is present and matches what we would have written: ambiguous. Sync and tier-2 detach refuse
  (ocx-child-conflict naming config.toml), write nothing and keep journal, state, key and sidecar.
- else: nothing to strip.
With rootUrls false none of today's root-URL fallbacks apply: neither the value fallback
(.or(Some(base_url)) in apply_design_b_config) nor the marker-only drop in strip_owned_root_urls; a root URL line
we do not own is left as it is (Codex ignores openai_base_url while model_provider = "opencodex").
The journal ledger keeps today's shape: in default mode its root-URL values are written as today; in authless mode
openai_base_url and experimental_realtime_ws_base_url are None. No new ledger field.
Without a sidecar (older Home, or a Child that never applied routing): owned = {authlessUnit:false, rootUrls:true},
pending = null, which is today's behavior exactly; the authless unit is never touched.
Tier 1 is unchanged (latest/previous injected sha cover both switch directions for an untouched file).
Stale sync (Home unreachable): the mode comes from sidecar.applied; with pending set or applied null the sync refuses
("routing change pending; the Home is unreachable") without writing; with no sidecar it is today's default.
A sync that also changes the settings digest keeps today's rollover path; step 4 precedes that commit's parity report.
Tests: faults at each JournalWriteFault point and a new AfterConfigWrite point, in both switch directions; config.toml
is old-or-new output; tier-1 detach restores pre-attach bytes; a retry with an untouched file converges; no routing
digest is reported until step 4; a fault followed by an external edit makes sync and tier-2 detach refuse without
writing (pending claim not honored); a default-only Child never removes a matching user-added unit; an authless-only
Child never removes a matching user-added root URL (marked or unmarked); a conflict refuses before the sidecar is
written; a stale sync with a pending transition refuses; the same-runtime relay heartbeat carries the new digest
after a routing-only sync.

R5 (P1 TOML ownership, consolidated after round 4; strip authorization per R4 round 5). Conflict detection for authless runs on the parsed document
(toml_edit, parse-only) after the owned artifacts (R4) are stripped: any root model_provider in any spelling;
model_providers.opencodex in any form (table, dotted, inline); a root profile = "X" whose profiles.X sets
model_provider. The selector (root model_provider = "opencodex") and the table [model_providers.opencodex] are one
unit, stripped only when R4 authorizes it (owned, or a pending claim on an untouched file):
- Before ANY removal of the table, the parsed document must show no profiles.<any>.model_provider = "opencodex";
  otherwise the case is ambiguous.
- Unit intact: a root model_provider whose value is "opencodex" (marker present or stripped by a comment-dropping
  rewrite) and a standard table whose keys and values equal exactly name "OpenCodex", base_url
  http://127.0.0.1:<listen port>/v1, wire_api "responses", requires_openai_auth = false. Both are removed, their
  marker lines included, and an implicit model_providers parent left empty.
- Selector changed by the user (another value) or absent, and table intact: the table is removed; a changed selector
  stays.
- Anything else (table edited, keys added or removed, inline/dotted form, selector "opencodex" without an intact
  table): ambiguous. Authless apply refuses with ocx-child-conflict:child_external_provider_conflict and writes
  nothing; a default-mode sync leaves it, keeps owned.authlessUnit true and exits with that conflict; tier-2 detach
  refuses with a conflict naming config.toml and keeps journal, state, key and sidecar. Never partial removal.
Tests: comment-stripped rewrite, multiline strings, BOM/CRLF, edited table, changed selector value, active and inactive
profile naming opencodex, inline table, a user unit present before attach (authless attach refused; never removed).

R6 (P1 older binaries, consolidated after round 4). No new field in state.json, the journal or its ledger. The only
new file is the routing sidecar (R4), which older binaries ignore; every detach path removes it after the strip. An
older ocx-child reads every file, but it cannot recognize the authless unit: its tier-2 detach or sync would leave
model_provider = "opencodex" and the table bound to a stopped relay. Supported downgrade: run ocx-child sync with
the link set to default (or ocx-child detach) with the current binary first. If an older binary already detached an
authless Child, remove the model_provider line and the [model_providers.opencodex] table from config.toml by hand
(documented in structure/remote-link.md and the guide).

R7 (P2 binding). The parity POST requires that exactly one admissible link owns the admitting key when the report
carries appliedCodexRoutingDigest (403 link_mismatch otherwise). Endpoint tests: missing bearer is 401 at the
listener; a direct handler call without admittedKeyId is 403; shared key id across two records 403; replaced
generation's key refused; expired lease refused; HEAD, Upgrade and any query 404; TS Child relay forwards only its
own link's read.

R8 (P2 lease cap). Counted under the mutation lock as the net live count after the write: liveAfter =
unexpired leases other than the instance's prior record + 1. Refused (409 lease_limit) only when liveAfter > 32 and
the instance's prior record was not itself live; replacing a live generation is never refused, even on a Home already
over the cap. Tests: cap boundary, expired-unswept prior at the cap refused, live replacement at the cap allowed.

R9 (P2 login-free proof). Rust integration: an authless attach, then POST /v1/responses to the Child relay with no
Authorization header; the mock Home asserts link-key admission and no caller credential. A real Codex smoke with an
isolated CODEX_HOME (no login) against the Child is attempted at check time; if the environment cannot run it, it is
reported NOT RUN. Docs state that a running Codex must be restarted to pick up a routing change.

R10 (P3 gates). ocx link status keeps emitting JSON without --json; the offline projection attaches codexRouting
from the store (applied null); exact-URL assertions in tests/cli/cli-link*.test.ts updated; new test files registered
in layout.json (or shard) and test-layout-expected; bun run test:ocx-child (both feature configurations);
cargo clippy --all-targets -- -D warnings. The PR body requests explicit security review (MAINTAINERS.md).


## Audit round 2 folds

- R3 timing: when no rollover happens, the sync's own parity POST may carry a lower sequence than the running relay's
  last report and be ignored as older; the relay's next heartbeat (at most a minute) then carries the new digest from
  the sidecar. Documented in structure/remote-link.md; the integration test reads the digest from the same running
  relay's heartbeat without a restart (a test-only interval hook gated like the existing test hooks).
- Older binary detach: superseded by R6 (round 4).
- TS Child dashboard relay (src/client/link-management-relay.ts) refuses the special link-management paths before
  forwarding; a test pins that codex-routing is refused there too (403 link_child_read_only or the existing refusal),
  so only the Child runtime itself, through its link key, reads its routing.

## Audit round 3 folds

R4 and R5 above were rewritten (snapshot and union ledger dropped; ownership mode-independent; profile check before
every table removal). R6 follows: no new persisted field anywhere but the sidecar. The P2 heartbeat concern is met by
writing the sidecar only after commit; the same-runtime heartbeat test is in R4's list.

## Audit round 4 folds

R4/R5/R6 rewritten: ownership of the authless unit and of root URLs requires the sidecar's write-ahead owned claims;
a stale sync with an in-flight transition refuses. Recorded P2 (pre-existing, not changed here): a sync that changes
settings persists the next settings ledger before config.toml, so a crash plus an unrelated external edit can leave an
old [features] fast_mode / multi_agent_v2 value that tier-2 detach no longer recognizes; this predates this unit and is
left for a follow-up.

## Audit round 5 folds

Round 5 read the file before the round-4 amendment was saved. Its conditions are folded into R4: conflicts are
checked before any claim is persisted; claims split into committed owned and in-flight pending (bound to the planned
config sha); a pending claim never authorizes a strip on a file that changed since; rootUrls false disables both
root-URL fallbacks.

## Audit round 6 (NEAR-PASS) folds

- P2 folded: when owned.rootUrls is true, the root-URL strip value comes from the journaled value or, when that is None
  (a default -> authless switch published its journal before a crash), from the validated link-bound state's listen
  port (http://127.0.0.1:<listen_port>/v1); when neither is available a present unmarked root URL is ambiguous and
  sync/tier-2 detach refuse keeping recovery assets. Test: comment-stripped default config, fault after journal write
  of a switch to authless, then tier-2 detach removes the unmarked URL lines.
- P3 folded: items 13-15 and 18 and the round-2 heartbeat note now match R3/R4/R6.
- Verdict: NEAR-PASS, 0 P0 / 0 P1. Build may start.

## Code review round 1 (independent review verdict FAIL, no P0)

Fixed in the build: P1 reattach to a new link id with a prior routing sidecar; P1 a pending- or owned-claimed remnant
that is not exactly intact is ambiguous and refused before any mutation; P1 attach preparation bound to input hashes
and revalidated after rollback capture; P2 the all-profile reference check also runs before the unit is created;
P2 routing backup bytes of an attach rollback live in a separate companion file so attach-rollback.json keeps its
schema. Contract amended (P3): appliedCodexRoutingDigest is omitted, never null; both parsers reject null.

Recorded P2 follow-ups (not changed in this unit):
- A second interrupted sync can replace the pending claim without carrying ownership already proven by the first
  (codex_routing.rs), so a later sync or surgical detach may refuse where it could have converged; it never deletes a
  user edit.
- A routing-only sync does not restart a relay whose recorded daemon has died (cli.rs); ocx-child restart recovers it.


## Code review round 2 (FAIL, no P0)

Fixed in the build: P1 hash-proven current claims are promoted to owned before a second interrupted sync replaces the
pending claim (this also closes the round 1 recorded P2 of the same shape); P1 detach restores attach-rollback bytes
only while each file still holds the captured or the planned bytes, otherwise it refuses and keeps every recovery file;
P2 the routing companion of an attach rollback is validated before detach changes the ownership phase.
Still recorded: a routing-only sync does not restart a dead relay and may report parity for a runtime it did not
verify; ocx-child restart recovers it.


## Code review round 3 (NEAR-PASS, 0 P0 / 0 P1)

P3 fixed: structure/remote-link.md describes the plan file's incremental ordering and how a pre-plan interrupted
attach is finished. Recorded P2 follow-ups (not changed in this unit):
- attach-rollback-plan.json does not bind the hash of the serialized attach-rollback.json snapshot; a snapshot damaged
  after a first attach published config but still parseable could make recovery delete config.toml instead of
  restoring the original bytes. Fix: store and verify the snapshot hash in the plan.
- With a 404 Home (no routing evidence), a user-owned model_provider = "opencodex" with a distinct external
  [model_providers.opencodex] table now blocks attach, sync and surgical detach, which the previous default path
  allowed. Fix: treat no-evidence as legacy and leave foreign provider material alone.
- Status and the parity heartbeat report authless while the table exists even if the user changed
  requires_openai_auth or base_url; reuse the intact-provider predicate with the bound port before reporting.
- A routing-only sync does not restart a dead relay and may report parity for a runtime it did not verify.

