# OpenAI Account Identity And Pool Operations

How OpenAI accounts are migrated, identified, and rotated once the account modes in
[OpenAI provider account modes](openai-tiers.md) are configured: wire identity, store concurrency,
pool plan exclusions and ordering, quota observations, and account-bound thread and file
retention.

## Migration and restore

Current configs use `openaiProviderTierVersion: 2`. Startup projects shipped v1 Direct/Multi
configs into one canonical `providers.openai` row, absorbs the legacy account-selection intent into
`codexAccountMode`, removes legacy public provider rows, and maps a legacy default to `openai`.
A marker-1 config containing neither Codex-forward row preserves that absence.

Known `openai-multi/<model>` selected ids are rewritten to bare ids in disabled/subagent/injection,
shadow, sidecar, Claude model/tier, and model-map destination fields. Rewritten arrays are
deduplicated in stable order; unrelated providers, API-key ids, and unknown passthrough fields are
not rewritten. Conflicting provider context caps keep the lower positive value with path-only
warnings.

Before the first v2 projection, opencodex creates a mode-0600, no-replace byte snapshot:

```sh
cp ~/.opencodex/config.json.pre-openai-tiers-v2.bak ~/.opencodex/config.json
```

The historical v1 backup is never overwritten. Restoring the v2 backup intentionally restores the
shipped v1 shape; the next startup re-migrates to the same marker-2 bytes.

A pre-existing snapshot that differs from the current config is classified before anything is written
(`src/config/openai-tier-backup.ts` `classifyOpenAiTierBackup`, re-exported through the `src/config.ts` facade): a snapshot that parses as a valid pre-migration (v1)
config is a user-intentional rollback point and is copied to a unique
`config.json.pre-openai-tiers-v1-rollback.<timestamp>.bak` path before startup retries the v2
migration backup; a snapshot that is unparseable or already tier-v2 is stale and is replaced with a
warning. The distinction matters because silently discarding a rollback point is destructive, while
preserving a stale one would block every later migration.

## Model and wire identity

[Pool installation identity](codex-installation-identity.md) is stable per account and OpenCodex home. Account-list rows retain each registered `slotId` and `slotKind`; optional `upstreamAccountKey` is a versioned HMAC of the ChatGPT account ID and user claim under the local administrator token. Native identity comes from the owned observation without passive credential reads; missing or conflicting claims omit the key, the native key needs one token that claims both the matching account and the user (an `auth.json` `account_id` alone, or account and user claims split across the ID and access tokens, omit it), Pool rows need the access token's matching account claim, and token rotation changes it. No raw identity or credential is serialized.
The optional [native reasoning retention policy](../transports/native-reasoning-retention.md#runtime-boundary) can permit reasoning ciphertext forwarding across a known model or account change on the same canonical ChatGPT destination. It does not change account selection, entitlement, cache isolation, continuation-id ownership or uploaded-file retention; cross-account acceptance is not guaranteed.

Native Spark membership and its model-specific request/tool exceptions are removed; the shared
[catalog retirement policy](../catalog.md#shared-catalog) preserves historical user selections.

- `openai` exposes one group of bare native Codex ids in Pool and Direct. Changing mode does not
  change catalog, selected, requested, or wire model identity.
- `openai-apikey` exposes namespaced API rows. Its trusted catalog contains `gpt-5.5`, `gpt-5.6`,
  Sol/Terra/Luna, and the three corresponding Pro variants. No generic `gpt-5.6-pro` alias exists.
- The Daybreak selector on Codex login and the API-key Daybreak alias use separate credential routes.
  On Codex login the confirmed account roster must grant the selector and list the concrete model
  with `daybreak_blue`. The optional `providers.openai.codexDaybreakModel` pins that exact model.
  Otherwise use the newest eligible numeric GPT version. Sol wins a same-version tie over Astra,
  Terra and Luna. Keep the selected concrete model fixed within the request and recheck the grant
  on a credential change. An incompatible pin or explicit program stops dispatch.
