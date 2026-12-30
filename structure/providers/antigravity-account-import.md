# Antigravity account import

Owner of the Cockpit Tools import for `google-antigravity` (`src/oauth/account-import/`): the
document schema, per-record admission and what is persisted. The CLI and dashboard entry points
call `importAccounts` in `src/oauth/account-import/service.ts`; the public workflow lives in the
providers guide.

- **Document.** `parseCockpitAccountDocument` (`src/oauth/account-import/parser.ts`) accepts a
  JSON array of 1–25 records, at most 256 KiB serialized. A record allows only `email`,
  `refresh_token`, `project_id`, `tags` and `notes`; any other key, a duplicate email, or a
  field outside its bound marks that record `invalid_record` without validating it.
- **`project_id` schema.** Optional. When present it must be a string of 6–30 characters matching
  the Google Cloud project grammar (a lowercase letter, then lowercase letters, digits or hyphens,
  not ending in a hyphen), compared exactly with no trimming. Wrong types, blanks, padding,
  controls, domain-scoped ids and oversize values are `invalid_record`.
- **Identity.** `validateAntigravityImportCredential` refreshes the token and reads the email
  from Google's userinfo endpoint; a mismatch with the record's email is `identity_mismatch`, so
  one token can never land in another account's slot.
- **Project precedence.** The project discovered for the refreshed token (`loadCodeAssist`, then
  `onboardUser`) always wins, and a record's `project_id` is then ignored. Only when discovery finds
  none does `project_id` become a candidate, and it is admitted only after
  `verifyAntigravityImportProject` (`src/oauth/account-import/google-antigravity-adapter.ts`) runs
  the account quota probe (`probeAntigravityUsageQuota`) with that account's own access token
  against that project and gets a parsed quota answer. Denial, rate limiting, transport failure, an
  unusable body or a thrown probe all end as `missing_project`. There is no shared default project.
- **No account write on failure.** A failed record and a cancelled request write no account, login or
  setting. Cancellation is checked after the probe as well, so a probe that admits after the request
  was cancelled still returns `import_cancelled` without a write.
- **Recovery data.** The import sends a refresh token, so it runs through the credential protocol
  (`src/oauth/credential-protocol/`). When Google answered with a new refresh token and a later check
  failed, `credential-wal/` keeps that token until the next import of the same file claims it. When the
  outcome of the request is unknown, only the hash of the sent token is kept, in
  `credential-retired.sqlite`, and importing that token again is refused: the user signs in through the
  browser. Neither is account state.
- **Exception: a token that an account already uses.** If a stored account holds the same refresh token, the request
  uses that token up. The account then gets the new token even if a later check refuses the record or the import is
  cancelled, because it would lose its login otherwise. It is saved like the result of any refresh of that account.
  Its identity, login and selection stay, and no account is added.
- **Persistence.** An admitted record is upserted by identity with the resolved `projectId` and
  `source: "credential-file"`. A later token refresh that discovers no project keeps the stored
  one (`mergeRefreshedCredential` in `src/oauth/merge-refreshed.ts`).
- **Output.** Results carry only fixed codes and counts; no token, email or upstream text.
- **Risk acknowledgement.** An imported Antigravity credential carries the same Google
  account-ban risk as a login (`src/oauth/antigravity-risk.ts`). `POST /api/oauth/accounts/import`
  refuses `provider: "google-antigravity"` with `403 {code: "antigravity_risk_not_acknowledged"}`
  unless the body carries `acknowledgeAntigravityRisk: true`, before `importAccounts` runs, so
  nothing is parsed, validated or written. Only the exact provider id is gated, matching the
  import's own admission. The dashboard holds every chosen file behind the warning dialog and sends
  the field only from that file's Continue; `ocx account import` prints the warning before reading
  the source and needs a terminal `y` or `--accept-antigravity-risk` (always the flag with
  `--stdin`), and refuses agent- or CI-driven runs.

Coverage: `tests/server/account-import.test.ts` and
`tests/server/account-import-project-fallback.test.ts` (fakes for validation, probe and upsert;
no live calls). The acknowledgement: `tests/oauth/oauth-antigravity-risk.test.ts`,
`tests/cli/cli-account-login-options.test.ts` and `gui/tests/provider-account-import.test.tsx`.
