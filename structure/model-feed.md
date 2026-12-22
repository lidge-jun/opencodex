# Model Feed

`src/model-feed/index.ts` is the pure parser for the `ocx.model-feed/1` payload. It accepts at
most 1 MiB of strict UTF-8 and requires compact JSON identical to `JSON.stringify` of the parsed
value. A BOM, duplicate keys, whitespace differences and literal negative zero are refused. It
performs no network, filesystem, signature, settings, timer, or caller work, and its runtime import
graph does not reach `src/providers/registry.ts` or `src/generated/`.

The parser validates `models` and `prices` independently. Unknown top-level fields and lists are
counted and ignored, while unknown model and price fields are counted and discarded. A bounded `requires` list drops a row
when it names an unknown field or feature. Invalid rules, malformed requirements, invalid values and
conflicts drop only the affected rows. No ignored value or field name reaches output or logs. Successful output owns frozen copies; `findModel` resolves IDs and aliases and
`pricesFor` returns prices ordered by effective date. Comparisons fold case and dots to hyphens
without removing prefixes or suffixes. Vendor names are lowercase lookup keys with letters, digits and hyphens, starting with a letter.
New well-formed reasoning level names are accepted alongside known levels. An input modality this client
does not know is left out of the row, and an unknown source label becomes `other`. Both are counted. IDs, aliases and
successor IDs cannot be URLs.

`src/model-feed/envelope.ts` owns the separate `ocx.model-feed.envelope/1` boundary. It checks the
envelope size before decoding, requires exactly `schema`, `payload` and `signature`, validates
canonical base64 and verifies the minisign box with `verifyMinisignBytes` and `decodePublicKey`.
The signed trusted comment is exactly `OpenCodex model feed ocx.model-feed/1 revision {revision}`;
the revision is compared with the parsed payload only after signature verification. The feed key
list is separate from the Desktop updater key list and is empty until the owner publishes a key.

`src/model-feed/reader.ts` is the synchronous request-side reader and storage owner. It loads one
verified `model-feed.json` from the selected OpenCodex config directory on first use, reads only a
bounded regular file without following the final symlink, verifies it again, and keeps the verified
snapshot in memory. Accepted replacements use the hardened atomic writer and owner-only `0600`
permissions. Higher revisions replace the copy; a lower revision or a different payload at the same
revision is refused; an identical same-revision payload does not write. A missing or damaged copy
is absent, and `modelFeed.enabled: false` ignores it while retaining the file. `currentModelFeed()`
is synchronous and never downloads.

`src/model-feed/refresh.ts` is the optional downloader and is not reachable from
`src/router.ts`, `src/server/lifecycle.ts` or `src/server/responses/core.ts`. It uses one fixed
HTTPS release URL, injected fetches in tests, manual redirects to the GitHub asset hosts, a timeout,
and `readBoundedResponseBytes` before verification. It sends no credential or identifying headers,
allows one in-flight request per config directory, enforces the hourly interval and exponential failure backoff from one minute to one hour, resetting on success,
uses `If-None-Match` only for a verified in-memory copy, and rechecks `isCurrent` before publishing.
Failures retain the last good snapshot and return fixed error codes without URL, path or row data.

`modelFeed.enabled` is default-on and changes only the feed reader/downloader policy. A malformed
section is treated as disabled while the rest of the configuration remains usable. Until the trusted
key list is populated, status is `no-key` and no request or stored copy is used. The running proxy
owns the status projection; `ocx status` and `ocx models feed status` read it through the runtime API.
If the proxy is unavailable, those CLI commands report a stored revision as `unchecked`, never
`stale`. The projection has state `off`, `no-key`, `none`, `current`, `stale` or `unchecked`; it
reports revision, issue time and age, last successful check, a fixed last-error code and ignored counters.
Stale data stays in use. The projection is included in `ocx status`, `ocx status --json`,
`ocx models feed status` and `GET /api/model-feed/status`.

When the setting becomes user-facing, update these docs-site pages together:
`docs-site/src/content/docs/reference/configuration.md`,
`docs-site/src/content/docs/ko/reference/configuration.md`,
`docs-site/src/content/docs/tr/reference/configuration.md`, and
`docs-site/src/content/docs/reference/cli.md`.

The revision floor and the key IDs it was set for live in `src/model-feed/baseline.ts`. Before each
app release or key change, the release owner must run `bun scripts/model-feed-baseline.ts --check
--published <file>` against the verified published feed and raise the floor as needed. This required
step must be wired in together with publishing, which waits for the owner. With no trusted keys the
check reports that it is skipped. An empty home is claimed before the refresh writes its lock or feed;
a populated unowned home is never claimed.
