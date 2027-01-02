---
title: CLI Providers, Accounts, and Models
description: Provider configuration, credentials, quota, and model catalog commands.
---

These commands configure upstream providers, authenticate accounts, manage credential pools, and control the model catalog exposed to Codex.

## Deferred text work with OpenAI Batch

Batch is off by default. For a machine that only needs to retrieve existing jobs, use this setting in `config.json`.

```json
{ "openaiBatchAccess": "read-only" }
```

This allows `list`, `status` and `results` through the local Batch CLI. Review and dry runs still work offline. Both paid commands stop before key lookup or upload. Use a [project key with only the required read permissions](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform). The local setting cannot restrict other software that has the key.

For the operator's separate environment, choose the following setting instead. Use only one form. Combining `openaiBatchAccess` with `openaiBatch` is invalid, even with `enabled` set to `false`. Older CLIs preserve `openaiBatchAccess` on export without enabling reads. Before switching modes, update and restart any older proxy sharing this file. Otherwise, saving an unrelated setting in that proxy can overwrite the change.

```json
{ "openaiBatch": { "enabled": true } }
```

The operator's `ocx batch submit` command uses the active key of the official `openai-apikey` provider. Independent text requests run asynchronously and spend API project credit separately from a ChatGPT subscription.

Choose a native model that [supports Batch](https://platform.openai.com/docs/guides/batch). Preview first. The preview needs no configuration, key or network access:

```sh
ocx batch submit --model gpt-4.1-mini --prompt "Summarize in three lines" --file one.txt --file two.txt --dry-run
```

To hand off the exact Batch input, add `--output FILE` to the preview command. `--output` is available only with `--dry-run`. The CLI writes the exact UTF-8 JSONL bytes to a new private file at the path you specify, refuses to overwrite an existing file, and reports the SHA-256 digest of those bytes. If you plan to use the exported file for a separate submission, review its contents, verify its digest, and confirm the intended API project independently. The `--json` preview also reports `creation` with `endpoint`, `completion_window`, and `metadata.source`. Use those values for the batch creation request so the batch can appear in `ocx batch list` for that project.

Export requires hard-link support. Choose an existing output directory where only your account and system administrators can write. OpenCodex checks the directory and its ancestors before staging and verifies the same destination again before saving. If the check fails, inspect permissions up to the volume root or choose a trusted directory on another volume. On Windows, the error message says whether the directory itself or one above it was refused, if OpenCodex can determine it.

For temporary files, OpenCodex tries the destination directory first, then your home directory, then the current working directory. It uses the first trusted, writable location on the destination filesystem. This fallback applies only to temporary files. To preview without saving, keep `--dry-run` and omit `--output FILE`.

The preview reports names and count without uploading. For a paid submission from the original inputs, run the command in your own terminal without `--dry-run` or `--output FILE`. The CLI submits once and returns a `batch_…` ID. It refuses a submission started by a coding agent or a CI runner, so Codex can prepare the preview and read results but cannot spend the credit. With no files it submits one prompt. Each named UTF-8 text file becomes a separate request: its contents, a shortened basename and the shared instruction go to OpenAI. No chat history or folder is included. OpenAI handles jobs within the 24-hour processing window; jobs can expire with partial results. You can close Codex or turn off the PC after submission. Interactive tools and follow-up turns are not batched.

For prompt text that literally starts with `--`, use the inline `--prompt=TEXT` form:

```sh
ocx batch submit --model gpt-4.1-mini --prompt="-- Summarize in three lines" --file one.txt --dry-run
```

Without `--dry-run`, check the model, request count, byte count and SHA-256 digest in your terminal. Choose **Yes** to charge the project associated with the active API key. The default is **No**. Standard input and standard error must both be terminals, even with `--json`. You can redirect the JSON result on standard output. To pin a project, use `batch review` and `batch approve`.

Save the submission output. It names the batch ID, its status and the input file ID. Add `--json > batch-receipt.json` to keep a JSON receipt containing `job.id` and `job.input_file_id`.

Only the OpenCodex installation that submits the batch writes an `ocx-batch` usage entry on `openai-apikey` for each item. Usage is initially recorded as unreported. For a batch submitted elsewhere with the preview's metadata, `ocx batch list`, `status` and `results` read the project data without adding local usage entries. Check the final cost on the API project's usage page.

Batch commands that contact OpenAI connect directly to `api.openai.com`. If a provider proxy, the global `proxy`, or an `HTTPS_PROXY`/`ALL_PROXY` variable applies to that host, those commands refuse before reading the key. To allow the direct connection, set the `openai-apikey` provider's `proxy` to `"direct"` or list `api.openai.com` in `noProxy`.

### Review and approve an existing JSONL file

Use a regular UTF-8 JSONL file of at most 16 MiB with one text-only Responses request per line, no byte order mark, and a final line feed. A file can contain up to 500 requests.

- Each row must contain exactly `custom_id`, `method` (the string `"POST"`), `url` (the string `"/v1/responses"`), and `body` (an object).
- Each `custom_id` must be unique in the file and match `/^item-\d{4}(?:-[\p{L}\p{N}._-]{1,20})?$/u`. Use `item-` followed by four ASCII digits and, optionally, a hyphen and 1–20 Unicode letters, numbers, periods, underscores, or hyphens.
- Each `body` must contain `model` (the same native Batch-capable model in every row), `input` (a nonblank text string at most 2 MiB in UTF-8), and `store` (the boolean `false`). The only optional field is `instructions`, a text string at most 64 KiB in UTF-8. Duplicate JSON properties are rejected.

For example, `requests.jsonl` can contain this single line:

```jsonl
{"custom_id":"item-0001","method":"POST","url":"/v1/responses","body":{"model":"gpt-4.1-mini","input":"Summarize this note: The library will open at noon on Friday.","store":false}}
```

Replace `PROJECT` with your OpenAI API project ID. Save the offline review receipt and check the model, item IDs, count and project. It binds the exact input bytes by SHA-256 and records the `/v1/responses` endpoint and 24-hour completion window. Use Bash or PowerShell 7.4+ for the receipt redirection shown below.

```sh
ocx batch review --input requests.jsonl --project PROJECT --json > review.json
ocx batch approve --input requests.jsonl --receipt review.json --project PROJECT --dry-run --json
```

Both commands run without configuration, credentials or network access. If another tool supplied the JSONL without a receipt for your project, review the file with `ocx batch review` to create that receipt.

Keep the project key in an OS account or environment controlled by the operator when handing off work from an agent. For paid approval, enable Batch and set the project key as the active key in the local official `openai-apikey` provider. Run `approve` without `--dry-run` in your own terminal with the same `--project` as the receipt. Check the displayed project and review details, then choose Yes to submit. Pressing Enter with the initial No selection cancels. Keep standard input and standard error attached to the terminal. You can redirect standard output with `--json > batch-receipt.json` to save the batch and input file IDs.

The CLI checks both files again after confirmation and sends the project ID in the `OpenAI-Project` header on upload and creation. A cancellation or mismatch sends no requests.

Use `ocx batch status BATCH_ID --project PROJECT` or `ocx batch results BATCH_ID --project PROJECT --json` later with the same API project. Results are matched to item IDs, including failures. `ocx batch list --project PROJECT` lists that project's OpenCodex jobs. Add `--after BATCH_ID` to read the next page. The project flag is optional for these reads. Job files remain subject to the project's retention policy.

The offline review receipt can be reused by another explicitly confirmed `approve` command. Each confirmed command makes at most one create attempt, so check whether an earlier attempt created a batch before retrying. If a creation error supplied an `input_file_id`, compare that known ID with `ocx batch list --project PROJECT` before considering another submission. If you lost a successful receipt and have neither its batch ID nor its input file ID, inspect candidate IDs with `status` and `results` and compare their details and outputs with the original task. If the match remains uncertain, do not resubmit the same work.

Leftover-argument errors from `account list`, `account current`, native main profiles,
and provider commands redact values of credential options, including `--code`, `--token`,
`--api-key`, `--key`, `--secret`, `--password`, and `--admin-token`, in both
`--option value` and `--option=value` forms. Local provider registration uses
`ocx provider add <name> --api-key <key>`; an inline `--api-key=<key>` is rejected
with its value redacted. `ocx provider edit` does not accept `--api-key`. It reads a replacement key from
piped stdin with [`--api-key-stdin`](#replace-the-active-api-key).

## Providers

### `ocx provider <subcommand>`

Non-interactive provider management. Registry entries are seeded by name; a custom name requires
both `--adapter` and `--base-url`.

| Subcommand | Supported flags | Action |
| --- | --- | --- |
| `list` | `--json`, `--jsonl` | List configured providers and the remaining registry entries; `--jsonl` emits one configured provider object per line. |
| `add <name>` | `--adapter <adapter>`, `--base-url <url>`, `--api-key <key>`, `--responses-path <path>`, `--auth-mode <key\|forward\|oauth\|local>`, `--default-model <model>`, `--github-copilot-host <hostname>`, `--set-default`, `--force`, `--json`, `--sync`, `--live` | Save locally by default; `--sync` attempts client sync in either output mode. `--live` writes through the running proxy and cannot combine with `--sync`. `--force` permits overwrite. |
| `edit <name>` | provider field flags, `--headers <json>`, `--model-context-tier <model=default\|long_context>`, `--github-copilot-host <hostname\|->`, `--upstream-http-version <http1.1\|->`, `--fast <on\|off>`, `--context-window <N\|->`, [connection, behavior and routing flags](#connection-behavior-and-routing-settings), `--api-key-stdin`, `--json` | Edit validated live provider fields without replacing key pools. Repeat `--model-context-tier` for multiple Copilot models. `--headers` merges custom request headers; pass `{}` or `-` to clear them. `--github-copilot-host` selects `github.com` or one `<tenant>.ghe.com` host for `github-copilot`; `-` clears it. |
| `test <name>` | `--model <id>`, `--yes`, `--json` | Check discovery; with `--model`, request one confirmed completion test. |
| `show <name>` | `--json` | Show config with API keys masked. |
| `remove <name>` | `--json`, `--live`, `--yes` | Local removal refuses the default and last provider. Live removal requires `--yes` and uses server dependency checks, default reassignment and account/custom-model cleanup. |
| `set-default <name>` | `--json`, `--live` | Select a local default, or update the running proxy with `--live`. |
| `pacing <name>` | `--json`, `--enabled <on\|off>`, `--rpm <number>`, `--min-interval-ms <integer>`, `--max-concurrent <integer>`, `--file <FILE\|->` | Read configured rules and runtime status; update scalars or replace rules from a file. File and scalar flags are exclusive. |
| `snapshot` | `--json` | Read a redacted, validated public provider-editor document from the running proxy. |
| `apply` | `--baseline <FILE\|->`, `--file <FILE\|->`, `--yes`, `--json` | Apply a reviewed editor document with a baseline comparison; removals/renames require `--yes`. |
| `selected <name>` | `--set <ids>`, `--clear`, `--json` | Read or update the provider model allowlist. |
| `quota` | `--refresh`, `--json` | Read provider quota reports. |
| `resets` | `--limit <n>`, `--json` | List recently detected quota-window resets. |
| `presets` | `--json` | List dashboard provider presets. |
| `account-mode` | `pool`, `direct`, `--json` | Select pooled or direct Codex account routing. |
| `import-cc-switch` | `--source <FILE>`, `--provider <id>`, `--apply`, `--restore`, `--allow-private-network`, `--json` | Preview, selectively apply, or restore keyless provider entries from a CC-Switch SQLite database (`cc-switch.db`) or legacy JSON file. |

```bash
ocx provider list --json
ocx provider list --jsonl        # one configured provider object per line
ocx provider test ark
ocx provider add anthropic --set-default --sync
ocx provider add local-dev --adapter openai-chat --base-url http://localhost:11434/v1
ocx provider show anthropic --json
ocx provider edit github-copilot --model-context-tier gpt-5.6-luna=long_context
ocx provider add github-copilot --github-copilot-host octocorp.ghe.com
ocx models --provider anthropic --json
ocx models live --provider ark --json
```

In Codex Pool mode, `ocx provider quota --json` excludes a fresh contributing seat from five-hour coverage when
its current quota observation confirms it has no short limit. Paused seats still count as missing coverage. Unknown or unreadable five-hour
quota still counts as missing coverage when the pool reports a five-hour window.

When the `openai-apikey` provider has a key, `ocx provider quota` also prints the OpenAI API prepaid balance state, and
`--json` returns it as `openaiPrepaidBalance`. The [providers guide](/guides/providers/#rate-limits-in-the-providers-overview)
describes the fields and explains why the state is normally `unavailable`.

`--jsonl` writes only configured providers, one JSON object per line, and omits the
`registryCount` summary from `--json`. Each object has the same fields as an item in the `configured` array.
Use it for scripts that process one configured provider object per line.
`--json` and `--jsonl` cannot be combined.

Each configured row also has `active`. It is `false` when this device is linked to a Home
(a Remote Link Child or a Hub-mode client): the row is local configuration that the Home's
providers shadow, so it does not serve requests while the link is connected. It is `true` when the
row actually serves, including when the link state cannot be read. Rows never carry credential
values: `baseUrl` drops embedded userinfo and masks credential-shaped query values such as `key`
or `token`, while keeping ordinary parameters such as `api-version`.

:::caution[Custom headers are not a credential channel]
`--headers` is for non-secret request metadata — routing hints, tenant or
project selectors, tracing ids. It is **not** a place to put authentication
material, and the validator rejects the standard credential header names
(`Authorization`, `X-Api-Key`, `Cookie`, and the rest) with a pointer to
`apiKey` / `authMode`.

The validator cannot recognize an arbitrary name such as `X-My-Token`, so the
boundary is yours to respect. Two reasons it matters:

- The JSON is a command-line argument, so a secret in it lands in shell history
  and in the process list, where any other process on the machine can read it
  before the CLI ever redacts anything.
- Header values are persisted in `config.json` in cleartext, unlike API keys,
  which have their own storage and masking path.

Use the supported credential login or stdin flow for secret entry. Do not place
keys in an agent transcript or copy them into command examples.
:::

### Local saves and live provider state

Start with offline discovery: `ocx provider --help`, then the leaf's `--help`.
`list` and `show` read local configuration; `add`, `remove`, and `set-default`
also use local configuration unless given `--live`. Other provider management
operations below require a running proxy. Check `ocx ready --json` and
`ocx status --json` before live work to confirm the intended target and version.
A local list does not establish that the proxy adopted a saved change.

Local `provider add <name> --json` reports `needsSync: true`. Adding `--sync`
actually attempts synchronization in both JSON and human output modes. Its
receipt adds `sync: {status, ok}`; only `status: "applied"` with `ok: true` clears
`needsSync`. No proxy (`not-running`), refused sync or failed sync returns nonzero
while preserving the local save. Policy-skipped or catalog-only results may exit
0 with `needsSync: true`; they are not an applied client sync.
Catalog ownership or saved-config safety refusals leave the catalog unchanged, return exit 1,
and show recovery guidance in human output or `sync.warning` in JSON, even if config injection succeeded.

For authorized live changes:

```bash
ocx provider snapshot --json
ocx provider add anthropic --live --json
ocx provider set-default anthropic --live --json
ocx provider snapshot --json
```

Live add uses the target's presets and refuses an observed existing provider
without `--force`. The check and server upsert are not atomic: concurrent changes
can race. Custom providers still need `--adapter` and `--base-url`; a name the
target does not offer as a preset, given without both, exits 2 with a message
naming it, and so does canonical `openai` when the target lacks its preset.
Nothing is written in either case. `--live`
never falls back to a local save; combining it with `--sync` is invalid.
Credentials belong in the supported human login or stdin flow, not CLI examples.

To remove an authorized provider, use `ocx provider remove <name> --live --yes --json`.
The server checks dependencies and applies default reassignment and account/custom-model
cleanup. Inspect the receipt and read back the target after a write.

A live receipt can be `{"success":true,"name":"example","catalogRefresh":{"status":"committed","changed":true,"degraded":false,"notices":[]}}`.
`success` means configuration persisted; it does not by itself prove catalog
convergence. For example, `{"success":true,"name":"example","catalogRefresh":{"status":"skipped","reason":"busy","retryable":true}}`
returns exit 1 even though the save succeeded. Failed refresh, or skips for
`stale`, `refused` and `catalog-unavailable`, also return nonzero. Preserve degraded
notices. Null, absent or `not-requested` refresh can exit 0 without a client sync.
Read back before recovery; do not repeat a persisted write to repair convergence.
Errors use safe prose on stderr, including in JSON mode, rather than a JSON error envelope.

`provider test <name>` without `--model` checks upstream model discovery connectivity. A failed connection exits 1; success and a static catalog with no applicable discovery endpoint exit 0.
`applicable: false` is an expected static-catalog result, not successful inference
or a failed connection.

To send one completion request for a chosen model, use:

```bash
ocx provider test my-relay --model my-model
ocx provider test my-relay --model my-model --yes --json
```

This test may incur provider charges. An interactive terminal asks for confirmation;
`--yes` accepts the charge warning. Non-interactive use and `--json` require
`--yes`. Using `--yes` without `--model` is a usage error. Declining confirmation
sends no request and exits 1. The command uses the running proxy's management API.

The completion test sends the fixed prompt `Reply exactly OK.`, requests a 32-token output cap, stops after 20 seconds or 64 KiB, and never retries or fails over.
It supports key-auth providers on the OpenAI Chat, Responses and Anthropic wires, and
local or key-optional rows on the OpenAI wires, including per-model wire overrides.
Anthropic probes require a non-empty key and post to `/v1/messages` with the default
`anthropic-version: 2023-06-01`; a configured `anthropic-version` header replaces it. They
send the key as `x-api-key` or as a `Bearer` token according to `apiKeyTransport`. Disabled, OAuth, forwarded-auth and unsupported adapter
or transport configurations return an applicability reason without sending a completion.
TLS profiles, HTTP version pins, enabled request pacing and custom executors with
a provider proxy override are currently unsupported.

Results include time to first text delta (TTFT), total latency, the requested and
wire model ids, sanitized upstream model metadata and a distinct match, mismatch
or unknown comparison. Missing or conflicting metadata is unknown. The comparison
uses the upstream id before masking, against the id actually sent after alias and
suffix handling. Provider-reported metadata cannot verify model identity:
`identityVerified` is always `false`. Generated text is not returned. A failed
completion exits 1; success and a not-applicable result exit 0.

### Connection, behavior and routing settings

`ocx provider edit <name>` also sets these fields on the running proxy. Several flags can go in one
command, and `-` clears a setting.

| Flag | Value | Applies to |
| --- | --- | --- |
| `--project`, `--location` | Google Cloud project ID and location | Google providers |
| `--preserve-responses-reasoning` | `on` or `off` | Custom Responses endpoints |
| `--transient-retry` | JSON [`transientRetryOn5xx`](/reference/configuration/providers/) policy | Any provider that supports the policy |
| `--daybreak-model` | Concrete GPT model ID. `ocx provider daybreak-models` lists confirmed ones | `openai` |
| `--model-context-window` | `model=tokens` | Any provider |
| `--openrouter-routing` | JSON object with `order`, `only` or `allowFallbacks` | OpenRouter |
| `--model-openrouter-routing` | `model=<json>` | OpenRouter |
| `--auto-review-model` | Reviewer model selector | Any provider except `openai` |
| `--auto-review-override` | `model=selector` | Any provider except `openai` |
| `--restrict-to-local-interactive`, `--quota-polling` | `on` or `off` | Antigravity CLI (ACP) |
| `--account-pool-strategy` | `sticky-cache`, `round-robin`, `least-used` or `pinned` | Antigravity CLI (ACP) |

```bash
ocx provider edit google-vertex --project my-project --location us-central1 --json
ocx provider edit openrouter --openrouter-routing '{"order":["anthropic"],"allowFallbacks":false}'
ocx provider edit ark --model-context-window model-a=200000 --model-context-window model-b=-
ocx provider edit ark --transient-retry '{"attempts":3}'
```

Repeat a per-model flag to change several models. Models you do not name keep their settings,
`model=-` removes one model, and a lone `-` clears them all. The two JSON flags without a model replace
the whole saved object, so include every value you want to keep.

An invalid value exits 2 without saving. So does an edit the proxy refuses, for example an OpenRouter
rule on another provider.

### Replace the active API key

```bash
printf '%s' "$NEW_KEY" | ocx provider edit ark --api-key-stdin --json
```

The key is read only from piped stdin, so it does not appear in shell history or the process list.
The flag cannot be combined with other edits. The command activates the new key, checks that it is
active, and then deletes the key it replaced. Other keys in the pool stay. To keep the old key as well,
use `ocx account add-key` instead. Use that command for an environment reference such as `${MY_KEY}` too.

A plain API key is saved in `config.json`, even when the provider kept its keys in the OS keychain. Run
`ocx provider keychain <name> store` afterwards to move it there. The old key's keychain item is not deleted.

Google credential JSON is stored in the OS keychain instead. Replacing it also deletes the old
credential's keychain item, unless something else still uses it.

The JSON result contains key IDs and never a key.

```json
{"success":true,"name":"ark","keyId":"1a2b3c4d","active":true,"previousKeyId":"5e6f7a8b","previousKeyRemoved":true}
```

`success: false` with exit code 1 means the new key was stored but a later step did not finish. The
`problem` field says which one, and `ocx account list <name>` shows the stored keys.

| `problem` | Meaning |
| --- | --- |
| `key_paused` | The same key is already stored and paused. It was not activated and the old key was kept. |
| `not_active` | The proxy lists another key as active. It may be the same key under another ID, or someone changed it at the same time. |
| `active_unknown` | The proxy did not confirm which key is active. `active` is `null`. |
| `previous_unknown` | The new key is active, but the proxy could not say which key was active before. An old key may still be stored. |
| `previous_not_removed` | The new key is active, but the old one is still stored. Remove it with `ocx account remove`. |

### Transport settings and request pacing

`provider edit` is already live. Use `--upstream-http-version http1.1` to pin that
protocol, or `--upstream-http-version -` to clear it. `--fast on|off` toggles Fast;
`--context-window N` sets a positive provider override and `--context-window -`
clears it. Omitted settings stay unchanged; zero is not a clear operation.

```bash
ocx provider pacing anthropic --json
ocx provider pacing anthropic --enabled on --rpm 30 --min-interval-ms 1000 --max-concurrent 2 --json
ocx provider pacing anthropic --json
```

The read returns `{provider, rules, status}`. `rules: null` means unconfigured;
`status` contains separate runtime queue/timing observations. Numeric flags alone
do not enable an unconfigured block; `--enabled off` disables pacing. RPM accepts
validated positive fractional values. Interval/concurrency require positive integers.

Scalar edits preserve the observed model rules but PATCH replaces the whole
block without CAS, so a concurrent edit can be overwritten. Use snapshot/apply
below when baseline comparison is required. For a complete rules object, including
model-specific rules, use `ocx provider pacing anthropic --file pacing.json --json`.
A minimal rules file is `{"enabled":true,"requestsPerMinute":30}`. File mode
replaces the entire block and cannot be combined with scalar flags. `--file -`
reads piped stdin; the input limits below apply.

### Snapshot, edit and apply with a baseline

Keep the same intended host and CLI context across these steps. Target pinning
lasts within one invocation; snapshots contain no target identity token.

```bash
ocx provider snapshot --json > providers.baseline.json
cp providers.baseline.json providers.next.json
```

Edit the next file and review the diff while preserving the original baseline.
Each document contains exactly `{defaultProvider, providers}`. Snapshot is a
read-only redacted editor projection, not raw config export. Do not add secret,
derived or unknown fields: credentials, any `headers` field and display markers
(`hasApiKey`, `hasHeaders`, `xaiResponsesOptInState`, `initialModelSelection`) are
not batch-editable. Raw configuration export may expose credentials and belongs
in a human-operated terminal outside an agent session.

```bash
ocx provider apply --baseline providers.baseline.json --file providers.next.json --json
ocx provider snapshot --json
```

Add `--yes` only for reviewed, authorized removals or renames. Batch PUT preserves
untouched private values and uses the public baseline to detect conflicts. It
does **not** perform single-provider DELETE's OAuth account cleanup. HTTP 409
returns exit 5: take a fresh snapshot, review concurrent changes and rebuild the
proposed edit. Do not replace the baseline or retry automatically. Unknown write
outcomes require inspection, not a rollback assumption.

Use regular UTF-8 JSON files or explicit piped `-`; at most one batch input can
be stdin. Each input has a 4 MiB limit and a 30-second read deadline. The combined
serialized `{baseline,next}` request must also fit 4 MiB. Interactive stdin,
special files, conflicting flags, invalid fields and unconfirmed removals are
refused before mutation with exit 2. Input errors never echo the submitted values.

### Keyless CC-Switch provider import

```bash
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db
ocx stop
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db --provider my-provider --apply
# Start the proxy in another terminal (or run ocx ensure), then add credentials:
ocx start
printf '%s\n' "$API_KEY" | ocx account add-key my-provider

# Separate rollback path (stop the proxy first; removes unedited keyless entries only):
ocx stop
ocx provider import-cc-switch --restore
```

`ocx provider import-cc-switch` projects values **only** from an explicit allowlist of non-secret metadata fields (provider IDs, app types, base URLs, wire dialects, and default models) from a plain regular CC-Switch SQLite database or legacy JSON file. Source and embedded-config bytes are read transiently to scan the input, while secret fields, free-text display names, and TOML comments are skipped at the byte level, never decoded into strings, written, or logged, and transient byte buffers are zeroed in `finally`. Narrow base-URL path rules (`http(s)://host[:port]` with an empty path or 1–4 lowercase `[a-z0-9._-]` API path segments such as `/v1`, `/api/v1`, or `/compatible-mode/v1`) and identifier/model syntax checks act as defense in depth and reject non-conforming values without echoing them. Source files are opened once with `O_NOFOLLOW | O_NONBLOCK` descriptor verification and deserialized read-only in memory for SQLite without temporary files; SQLite files with multiple hard links (`nlink > 1`) are refused so sidecar checks cannot be bypassed via an alias path, and if a sibling `-wal` or `-journal` file is non-empty, import refuses and asks you to close CC-Switch (or checkpoint the database) and retry. Only import from a trusted local CC-Switch source, and verify every printed ID, model, and `baseUrl` before adding credentials:

- **Preview (default):** requires `--source <FILE>`, writes nothing, and reports discovered, eligible, conflicting, and invalid entries.
- **Apply (`--apply`):** requires `--source <FILE>` and a stopped proxy (`ocx stop`), and is refused on a Remote Link Child. Repeat `--provider <id>` to import only selected entries, or pass `--allow-private-network` to permit loopback or private-network base URLs. Even without a prior preview, `--apply` prints every imported provider ID, default model, and destination URL before writing keyless provider entries and recording a rollback journal at `$OPENCODEX_HOME/cc-switch-provider-import-journal.json` (`stdout` in text mode, `stderr` in `--json` mode); a second apply is refused while an active journal exists. Verify the printed entries, start the proxy (`ocx start` in another terminal or `ocx ensure`), and add credentials with `printf '%s\n' "$API_KEY" | ocx account add-key <provider>` (piped stdin) or `ocx login <provider>`.
- **Restore (`--restore`):** separate rollback path (not a continuation of adding credentials) that requires a stopped proxy (`ocx stop`), is refused on a Remote Link Child, and takes no `--source`, `--provider`, or `--allow-private-network`. It inspects `auth.json` read-only at the byte level (failing closed if unreadable or malformed) and removes only providers from the active journal that still match their imported keyless state and are not selected as `defaultProvider` or referenced by routing, combos, fallback policy, OAuth accounts, or API keys.

## Remaining quota

### `ocx quota [--provider <id>] [--refresh] [--json]`

Shows what each provider and account that reports quota has left, one row per account. A provider with no reading
and no listed account has no row. Where each account has its own quota, an account whose reading is missing or
failed keeps its row. A `claude-cli` login appears after its first reading, and each named
profile has its own row. `--refresh` does not read named profiles. Use `ocx account claude-cli refresh-quota` for those.

```bash
ocx quota
ocx quota --provider anthropic
ocx quota --refresh
ocx quota --json
```

Without `--refresh` the command shows the readings the proxy already holds and sends nothing upstream. The
`READ` column gives the age of each reading. `--refresh` refreshes provider reports globally before filtering the displayed results, even with `--provider`.

| Column | Meaning |
| --- | --- |
| `5H`, `WEEKLY` | Share of the window left, then used |
| `CREDITS` | Balance left, then used, in the provider's own unit |
| `RESETS IN` | Time until the 5h and weekly windows refill, or until credits expire. Other windows show theirs under `OTHER` |
| `STATUS` | `ok`, `warn` from 70% used, `critical` from 90%, `exhausted` from 99.5%, or `sign in again`, `paused`, `read failed` and `unknown`. An account in cooldown adds `circuit open` or `circuit half-open`. API keys in cooldown show as one combined state on the provider row |
| `MACHINE` | Only on a Remote Link Child: the Home that answered |
| `OTHER` | Monthly, model and response-header limits, when there are any |

A spent credit allowance shows `critical` when a recent routing check says the provider's single API key can still
serve, for example because purchased credit remains. With several keys or an older check it shows `exhausted`.

`*` marks the active account. A `(provider)` or `(pool)` row appears when the provider reports something its account
rows do not show, such as a newer reading. The combined figure of a Codex pool is normally
no newer than its accounts, so only `--json` shows it. API keys known only from response headers get one row per key and model.

`--json` prints the `ocx.unified-quotas/1` document of `GET /api/unified-quotas` unchanged. `ocx provider quota` keeps
its own report. On a Remote Link Child, run `--refresh` on the Home. An unknown option exits 2.

### `ocx inspect accounts --provider <id> [--json]`

Explains why automatic selection can or cannot pick each account of one OAuth login: how many known models it is
eligible for, pause or sign-in state, cooldown, requests in flight and the last token refresh of the running proxy. The command only reads,
and rows carry the account id without an email or label. An account that automatic selection may not pick can still
serve requests as the active account when there is no alternative, unless it is paused or needs a new sign-in. `--json` adds the eligible model ids. On a Remote Link Child the command is
refused. Run it on the Home.

```bash
ocx inspect accounts --provider kiro
```

## Authentication

### Diagnosing missing main-account quota

`ocx account list openai --quota --refresh --json` includes a `quotaRefresh` object on
the main-account row when that operation attempts a WHAM usage read. The existing
`GET /api/codex-auth/accounts?refresh=1` response exposes the same diagnostic.

Its `status` is `ok`, `not_reported` (no parseable quota in a successful response),
`http_error`, `timeout`, `network_error`, `invalid_response`, or `internal_error`.
Only `http_error` includes a numeric `httpStatus`. No raw response, error message,
credential, or account identifier is included in this object. Cache-only reads,
credential deferrals, and invalidated account snapshots omit it; older servers
also omit it. Absence is not proof of success. A non-success HTTP status remains
`http_error` even if its error body cannot be read; `timeout` and `network_error`
describe failures before headers or while reading a successful response.

A valid login does not guarantee that this separate usage request succeeds.
These categories do not change authentication, account selection, or quota
freshness rules, and do not turn unknown quota into zero usage. This diagnostic
currently covers the native main account, not pool-account refreshes. When
reporting missing quota, share the category and HTTP status rather than credential
files or a raw network capture.

### `ocx login <provider>`

Start the provider's registered login flow. OAuth-style account providers open a browser and store
credentials under `~/.opencodex/` (refreshable tokens rotate automatically; durable key grants such
as OrcaRouter are reused until the provider revokes them); API-key login providers open their key dashboard, prompt for the
key, validate it when possible, and save the resulting provider config. The command prints the
currently accepted OAuth and API-key provider ids when the name is missing or unknown.

Failed OAuth logins exit with status 1 and print a fixed diagnostic: the HTTP status and standard
OAuth error code (such as `invalid_grant`) when the provider returned one, `network_error` or
`timeout` when the provider could not be reached, `configuration_error` with the reason when a
local setting such as a Codex account namespace blocks the login, and `oauth_authentication_failed`
otherwise. Pool 2 (`anthropic2`) also reports `configuration_error` before prompting when a custom
provider owns that name or its config file cannot be read or parsed.

Use the same command to **reauthenticate** after `ocx status` / `ocx doctor` reports
reauthentication required or a terminal refresh failure (or use Reauthenticate in the dashboard).
Codex pool accounts are not one of those OAuth or API-key providers, but `ocx login codex` reaches
them anyway: it routes to the account-pool login, so `ocx login codex --reauth` is the same thing as
`ocx account reauth codex`. The dashboard Codex account pool (Reauthenticate) does it too. That route
runs inside the proxy, so it needs a running one.

For the ChatGPT OAuth provider, an explicit terminal OAuth code confirming an expired
or revoked refresh grant requires signing in again. Free-text descriptions alone never
require reauthentication. Temporary token-service failures, timeouts and cancellation leave the account
eligible for a later refresh. Browser token exchange and refresh each have a 30-second
per-fetch deadline covering headers and body. HTTP-derived errors show only the status
and an allowlisted OAuth code. Cancellation, timeout and transport failures use fixed
messages without the original reason or cause.

```bash
ocx login xai
ocx login anthropic
ocx login orcarouter-oauth # browser consent + S256 PKCE
ocx login orcarouter       # paste an existing API key
ocx login anthropic --headless # no browser, no local port
```

`--headless` runs the **code-display** login for hosts whose browser cannot reach the proxy's loopback
callback (containers, remote servers). The command prints an authorization URL; approve it in any
browser, and the provider shows a `code#state` string to paste back at the prompt. No callback port
is bound and no browser is launched. `anthropic` and `anthropic2` support it. `xai` has no code page, so
`--headless` runs its device login instead: the command prints a URL and a short code, you confirm the
code in any browser, and it finishes on its own with nothing to paste. Any other provider exits
with the list of providers that do. For Codex accounts use the device-code login instead,
`ocx account login codex --device` — `ocx login codex --headless` is refused rather than passed on.
A code-display login's paste window is 10 minutes, and each login accepts one code: if the exchange
fails, start a new login. A successful login becomes the provider's active account, exactly
like a browser login.

A Claude account that belongs to several organizations can be added once per organization: sign in
again and pick the other organization on Claude's consent screen. When this machine has a usable
Claude Code credential, `ocx login anthropic` imports it without showing the consent screen, so run
`ocx login anthropic --headless` to choose another organization. Each
organization has its own subscription and limits, so it becomes its own pool account instead of
replacing the first. Logging in to an organization that already has an account refreshes that
account. The dashboard shows each account's organization name under its label once Claude has
reported it (at login or on the next token refresh). The account list exposes these names to
dashboard sessions and full management credentials.

All of this depends on organization evidence, which Claude reports at login and on token refresh;
it is recorded only when that report succeeds. A confirmed different organization gets its own
account. When the login's organization is known, an existing account
with no recorded organization (for example, one saved before this release) is checked through its
own token, if that token is still current. An account of the login's organization is preferred.
Otherwise, if the existing account's organization stays unknown (expired token, failed check, or a
login whose own organization was not reported), the login may replace it, as earlier releases did.
If Claude reports the new grant's organization during sign-in and the account profile is unavailable,
the login still preserves an active account whose confirmed organization differs.
If Claude confirms the organization and supplies an email address without an account UUID, sign-in
can update the single account with a matching email in that organization. The part before `@` and
internationalized domains match exactly after trimming surrounding whitespace. Other domains are
compared without regard to ASCII case. If no account matches in the confirmed organization, sign-in
adds a separate account and preserves existing accounts, including older entries without an email
or account UUID. A later sign-in with a confirmed account UUID can update the single account
without a UUID whose email and organization match. The grants must share a refresh token or the
saved account's profile must confirm the same account UUID. Without that confirmation, sign-in
keeps the existing account and can add a separate one with a distinct refresh token. If another slot
in the pool already holds the incoming refresh token, sign-in and reauthentication stop and ask you
to try again.
If several accounts match in the confirmed
organization, sign-in stops without changing any of them. To reauthenticate the intended account, use
`ocx account login anthropic --id <account-id> --reauth`. When Claude supplies only email and
organization, reauthentication requires a matching email and a confirmed matching organization on
the existing account, and no other account of that organization with the same email. If its
organization is unknown, retry when Claude can return the account
profile. You can remove a duplicate with
`ocx account remove anthropic <account-id> --yes`.
If an account changes during organization verification and the writer cannot confirm its current
organization, retry the login or Claude Code credential import.
Reauthentication also checks existing accounts through their usable tokens when their organization
is missing. It refuses a grant for a different confirmed organization or one another account
already holds. If an account changes during that check and its organization can no longer be
confirmed, retry reauthentication. Sign in separately to add another organization. When Claude Code
rotates both tokens and the same Claude account has another entry in either Anthropic pool,
automatic adoption requires matching organization proof for the existing account and the new grant.

OAuth reauthentication preserves operator settings such as model selections, pricing overrides,
and account failover preferences. Login-owned transport/authentication fields and registry-owned
catalog metadata are refreshed. A live-discovery provider keeps its selected default model; a
static provider can replace a default that no longer exists in its refreshed catalog.

**Google Antigravity can get Gemini and Antigravity access on your Google account disabled.** The
Antigravity login is issued for Google's own Antigravity app, and users of third-party tools have
reported that access on their Google accounts being disabled with
`This service has been disabled in this account for violation of Terms of Service.`
That ban covers the Google account's Gemini Code Assist and Antigravity access, and getting it back
depends on Google's appeal process. Use only a separate account you can afford to lose; a Gemini API
key (the `google` preset) is the supported way to use Gemini from other tools. Every way of adding an
Antigravity account therefore asks first. `ocx login google-antigravity`,
`ocx account login google-antigravity` (including `--reauth`) and
`ocx account import google-antigravity` print the warning and continue only when a terminal answers
`y`. A non-interactive run must pass `--accept-antigravity-risk`, which skips the question but still
prints the warning; without it the command exits before contacting the proxy or reading an import
document. `--stdin` imports always need the flag, because the document occupies stdin. The flag is
refused for any other provider, and a run driven by a coding agent or CI runner is refused with or
without it: only the account owner can accept this risk (see `AGENTS_INSTALL.md`). The dashboard asks
through a checkbox that starts unticked every time, and the management API refuses an Antigravity
login or import that does not carry the acknowledgement.

For Antigravity, an upstream `401` can refresh the rejected account’s OAuth credential and
retry the request once. The retry uses that credential’s Cloud Code Assist project. If refresh
fails or no usable project is available, the request returns an authentication error; use the
reauthentication flow above. A second `401` does not start another refresh/retry cycle.
A `403` asking to verify the account quarantines that credential as `needs-reauth(verify)`;
when account failover is enabled, the request can retry on another eligible account. Complete
Google's account verification, then run `ocx login google-antigravity`. Silent token refresh
does not clear this verification requirement. A `403` whose typed Google error details carry
`TOS_VIOLATION` means Google suspended the account. For first-party Cloud Code Assist OAuth
requests, the credential is quarantined as
`needs-reauth(tos)` with the health "Account suspended", the client receives a fixed
`Antigravity account suspended (TOS_VIOLATION)` message, and failover works as above. Silent token
refresh keeps the account out of the pool. The dashboard shows an Account suspended badge and directs
you to appeal with Google before signing in again. If OpenCodex cannot save the quarantine, this adapter exchange preserves the original `403` without another recovery send; the account has not been durably quarantined. If a sibling request cannot be built or admitted for sending, the exchange delivers the original `403` through normal error formatting. An enclosing combo or policy route can still apply its existing fallback rules.

For fetch-based web-search requests, automatic sibling rotation accepts only a complete, bounded
Google error envelope containing `error.details[].reason === "VALIDATION_REQUIRED"` or a `PERMISSION_DENIED`
access denial. Verification wording alone does not rotate. This request-scoped recovery uses the sibling's token and project
without persisting a `needs-reauth` mark; cancellation, committed output, budget exhaustion or an
unavailable sibling preserves the failure.

A proxy that is already running picks up the new credential without a restart: the CLI asks it to
reload that one provider from disk, and the request carries no credential of its own. If the
running proxy cannot accept that request — most often because it started from a build that predates
attested reload — the login still succeeds and the credential is still written to disk, but the
live process keeps serving the previous one. The CLI says so and asks you to restart:

```
⚠️  A proxy is running but could not reload this provider (unattested-target).
   The credential is saved to disk; the running proxy keeps using the previous one.
   Restart it to pick this up: ocx restart
```

### `ocx logout <provider>`

Remove the stored OAuth credential locally by default. `--json` reports
`{schemaVersion:1, ok, provider, removed}`; missing credentials return
`reason: "not_found"` and exit 4, while removal returns exit 0.

For a requested logout on the running proxy, `ocx logout <provider> --live --json`
accepts public OAuth providers and returns
`{schemaVersion:1, success:true, provider, live:true}`. It does not sign out
Codex/native-main or remove one selected account. It never deletes local credentials
before the live request or falls back to local deletion after failure.

## Accounts and key pools

### Pool policy, account thresholds and paid-credit intent

Read offline help, then the selected target's policy before changing it:

```bash
ocx account pool --help
ocx account pool openai --json
ocx account pool anthropic --json
```

These are live management reads. The response includes `provider`, `kind`,
`supported`, nullable stored policy, `enabledEffective` and optional `inert`.
A numeric `upstreamFailoverThreshold` advertises Codex failover support. For other writes, check `supported`.
For generic OAuth, `enabledEffective` reports the preference after inheritance, without checking
account availability. `inert` reports whether the kernel is off. A zero threshold and `enabled: false` are independent.
Use `--enabled on|off`, `--threshold 0..100`, `--strategy`, `--sticky 1..100`, and
`--quota-window` only where supported. OpenAI does not support pool enabled/window
writes; `reset-first` is for OpenAI and generic OAuth pools (never Anthropic), `reset-near-weighted` is for Codex and Anthropic only, `preserve-long-quota` is Codex-only, `least-loaded` Kiro-only, and Anthropic windows
are `five-hour`, `weekly`, `max-utilization`. Omitted fields stay unchanged.
| Pool | Option | Effect |
| --- | --- | --- |
| Anthropic or Anthropic 2 | `--native-messages on\|off` | Prefer native Messages or turn that preference off. |
| Kiro OAuth | `--max-concurrent-per-account 1–100\|clear` | Limit simultaneous requests on one account or remove the cap. |
| API key | `--cache-affinity auto\|session\|turn\|off` | Choose how requests reuse a key. |
| OpenAI Codex | `--failover-threshold 0–20` | Move new sessions after this many consecutive transient failures. The default is 3 and 0 disables it. |

Use `ocx account pool openai --strategy round-robin --sticky 5` for strategy and sticky-limit changes.
The CLI checks the selected proxy's capabilities, sends one partial update and reads the policy back.
If confirmation fails, inspect the current policy before retrying. A `config_bookkeeping_failed`
warning means the policy was saved but post-save bookkeeping failed.

Enable [weighted reset placement](/reference/configuration/providers/#reset-near-weighted) with `ocx account pool openai --strategy reset-near-weighted` or `ocx account pool anthropic --strategy reset-near-weighted`.

```bash
ocx account pool anthropic --threshold 80 --quota-window five-hour --json
ocx account pool anthropic --json
ocx account auto-switch openai status --account <id-or-alias-or-main> --json
```

An explicit `--account` selects the OpenAI per-account threshold. Actions are
`status`, `on` (80), `off` (0), `inherit` (null), or `threshold N` (0–100).
Without `--account`, the existing auto-switch command remains pool-scoped.
The result is `{ok, id, autoSwitchThresholdOverride, autoSwitchThreshold}`;
read the nullable override and observed effective value separately.

Paid-credit use after included quota is a distinct policy requiring explicit
spending intent. `ocx account credits openai <id-or-alias-or-main> on|off --json`
targets one account. `ocx account credits openai --all on|off --json` is exclusive
with that selector: on records current selectable IDs plus main, off clears the
list. Receipts are `{ok, id, creditsAfterLimit}` or `{ok, all, ids}`; retain the
actual returned IDs and read back `ocx account list openai --json`. Showing credit
balances with `--show-codex-credits` does not enable this policy. Do not enable
credits to recover from a failed login or quota read.

### Quota activation and reset-grant observations

```bash
ocx account quota-activation openai <id-or-alias-or-main> --window fiveHour off --json
ocx account list openai --json
ocx account anthropic-reset-grants --json
```

Quota activation accepts `fiveHour` or `weekly`, deliberately different from
Anthropic pool `five-hour`. It writes one account/window toggle; enabling can
schedule quota refresh. `{ok, id, window, enabled, available}` reports policy and
observed availability, not completed refresh. Unavailable enablement may return
409; disabling is still allowed. It never consumes a reset grant.

Anthropic reset-grants accepts an optional exact Anthropic account ID, not a
Codex alias/main selector; omission uses the existing active/fallback choice.
The GET may contact the upstream status service. It reports eligibility/reason,
grant counts, nullable dates, cooldown, pending operation and journal availability.
Empty grants are not the same as unavailable status. It never consumes a grant
or resumes a pending spend. Consumption remains a human GUI operation.

### Use remaining included quota

To keep using a selected account past a proactive switching threshold or the main-account
protection threshold, explicitly enable its remaining-quota preference:

```bash
ocx account use-remaining openai main on
ocx account use openai main
ocx account use-remaining openai main status --json
ocx account use-remaining openai main off
```

Replace `main` with a unique pool-account ID or alias to target an added account.
Enabling this disables proactive usage switching for that account. For the main login, it also
bypasses the main-account hard lock, including at 100%.
The preference persists across restarts until turned off; original threshold settings remain
stored and resume applying when it is disabled. It does not select an account itself or override
round-robin scheduling, manual/automatic pause, entitlement checks, reauthentication, or upstream
cooldowns. Paid-credit permission remains a separate setting; enabling this never opts an account
into credits or redeems a reset grant. At 100% Codex Desktop disables Send for every model.

`GET /api/codex-auth/accounts/use-remaining?id=<account-id>` reads the live policy.
`PUT /api/codex-auth/accounts/use-remaining` accepts `{ id, useRemainingQuota: boolean }`.
Both require the existing management authentication. This control is currently exposed through
the CLI and API.

### Main-account quota protection

In **Codex settings → Multi-auth → Advanced settings**, **Block main account**
is on by default beside Ultra Fast. Switching it off applies immediately; turning it back on first
shows the consequences, and cancelling does not change the setting. The main-account card shows
monitoring, unknown usage, or a current policy block even when Advanced settings is closed.

The default follows from what a drained main account does to Codex Desktop: once the ChatGPT
account window reports **0%** remaining, Desktop disables its send button and the account stops
accepting turns until the window resets. The lock can reduce ocx's own traffic before that point ([#5694](https://github.com/lidge-jun/opencodex/issues/5694)). The cost is Luna
Reserve: while the block is in force, Reserve on that main account cannot activate. To let the main
account run to exhaustion and hand over to Reserve, turn the switch off.

The **5h and weekly windows each block independently**, at 98% by default; monthly-only
accounts use the monthly window. `codexMainAccountHardLockThresholds` accepts `short` and `long`
integers from 80 through 100, with `short <= long`. The main card's threshold editor, settings API,
and `ocx system settings --main-account-hard-lock-short 95 --main-account-hard-lock-long 98`
can change them. Invalid persisted settings appear in startup diagnostics and
`GET /api/settings` as `mainAccountHardLock.configIssues`.

A window releases when its own known reset passes and OpenCodex requests a fresh usage reading.
The main card can show a measured window as blocked with **reset time unknown** when its reset
time is unavailable or unusable. Choose **Refresh quotas** to request a new reading. A fresh
reading can supply a reset time or clear the block if usage is below the threshold.

On the main card, **Use until 100% for this window** temporarily unlocks that window until its
reset. If the reset time is unknown, the card asks for confirmation and uses a fallback expiry
of at most one window length. An observed reset can end that unlock sooner. A main login change,
an OpenCodex restart, or a different observed window can also end an unlock. The other window
can still block.

`ocx system settings --main-account-hard-lock-unlock short` and
`--main-account-hard-lock-resume short` unlock or resume protection (`short`, `long`, or `both`).
Send unlock or resume alone. `PUT /api/settings` accepts `codexMainAccountHardLockUnlock` or
`codexMainAccountHardLockResume` with the same values. The persistent `use-remaining` preference
for `__main__` and enabled, spendable credits after limit bypass the lock. Paid credits still
require permission. At 100% Codex Desktop disables Send for every model. The lock does not
reserve quota against concurrent or outside use.

**While the lock blocks, requests can fall back to another model instead of failing.** The
**Fallback while blocked** row sits beside the protection switch and works like the shadow-call
row: picking a model — for example `deepseek/deepseek-chat` — turns the reroute on immediately,
the optional thinking effort applies to it, and the switch pauses the reroute without forgetting
the model. While the block is in force and no Codex account can serve a request for a native Codex
model, that request is routed to the fallback model (with the configured effort) instead of being
refused. A usable Pool account still serves the request first; provider-qualified selectors,
combos, account-qualified rows and Luna Reserve keep their own destinations; and a fallback that
itself names a native Codex model is ignored, because rerouting gpt-* to gpt-* would only re-enter
the same refusal. The lock itself is unchanged: it releases on its own as before, and the reroute
ends with it. Configure `codexMainAccountHardLockFallback` in `config.json` as
`{ "model": "deepseek/deepseek-chat", "reasoningEffort": "low" }`; `enabled: false` pauses the
reroute while keeping the model. An absent section, an omitted model, or a malformed section means
requests are refused as usual; `reasoningEffort` must be a declared effort. The settings API
accepts the same object, rejects invalid writes before mutation, and `null` clears the section.
On a running proxy, use `ocx system settings --main-account-hard-lock-fallback-model deepseek/deepseek-chat --main-account-hard-lock-fallback-effort low`.

**Routed sessions keep working while the lock blocks.** When you switch a conversation to a routed model
(Claude, Gemini, any non-native provider model) while the lock is in force, Codex may still send a
compaction on the previous native model, or a compaction routed to a native model by `compactionRouting`.
OpenCodex sends that compaction to the conversation's routed model instead of refusing it, as long as an
earlier turn of the same conversation thread, from the same client, was routed. A conversation whose
latest turn you sent to a native model keeps the lock's refusal. The first compaction right after
switching from a native model, before any routed turn, is refused; current Codex versions then retry it
on the newly selected model.
The same applies to the automatic review Codex runs on a routed conversation, to review and helper threads it starts from that conversation (for example the thread title), and to subagents: while the lock is in force and no Pool account can serve native models (or the main account is used in Direct mode), OpenCodex's subagent roster suggestions for a routed conversation leave out the native models nothing can serve, keeping routed models and models pinned to another account. A subagent that is explicitly started on a native model is not redirected: it is served wherever the lock allows and otherwise receives the lock's refusal.
Codex's built-in web search follows the same rule: in a routed conversation, a search the lock refuses is served by the web-search backend you configured for OpenCodex, when that backend is not OpenAI and is ready; otherwise the search is refused as before.

The dashboard and `ocx status` show **possible usage outside opencodex** when fresh readings rise
by at least one point in the same reset episode without recent main-account activity through this
proxy. This is an advisory observation, not proof: a long-running turn can also cause it. The lock
may not prevent exhaustion from outside traffic. The process-local notice clears on identity or
reset changes and expires after six hours or at the observed reset, whichever comes first.
`ocx status --json` exposes the state, effective thresholds, blocking window kind, and optional
`externalUsage` warning under `mainAccountHardLock` when live management evidence is available.

An unreadable 5h reading cannot hide a weekly block. Unknown usage does not fabricate a zero, and a missing reading does
not erase an already measured blocking tuple. A window whose known reset has passed no longer blocks and prompts a fresh usage read.
While blocked, recovery checks owned usage metadata on a capped 5/10/20/40/60-minute schedule, so a reset
redeemed outside opencodex is noticed before the predicted reset; the first check waits five minutes, checks
stay at least five minutes apart, and the next check is pulled in to the latest known blocking reset. A paused
or reauthentication-required main receives no checks before its predicted reset. A longer `Retry-After` also delays profile and token preparation. Fresh valid usage or authoritative window-absence evidence can also lift the block. In Pool mode, a quota `--refresh` bypasses cache freshness but still honors failed-read pacing;
a deferred read makes no new diagnostic attempt. Other pause, reauthentication, and upstream limits remain independent.
Before refusing a request, if the usage behind the block was last measured more than 60 seconds ago, OpenCodex may read usage once more. When that fresh reading no longer blocks under the configured thresholds, for example after a reset redeemed outside OpenCodex cleared every blocking window, the request is resolved again; a reading that still blocks, or a failed or deferred read, keeps the refusal. Concurrent refusals share that read, the main account gets at most one such read per minute, and failed-read pacing, a paused or reauthentication-required main, and native-main maintenance skip it. A request that authenticates as the main login itself uses its own credential for that read and never the stored one.

Protection treats one fresh valid WHAM usage response as a replacement for the old 5h reading when
its primary window explicitly lasts **at least 24 hours** and reports valid usage, or its primary window is
explicitly `null` and a measured secondary supplies the weekly usage. In either case, secondary/tertiary
windows must be explicitly `null` or explicitly last at least 24 hours and report valid usage. This follows the parser's short/long boundary, so a
one-day window qualifies as well as weekly/monthly windows. The current window still uses the same
configured long-window threshold (98% by default). This relies on the single reported snapshot; repeated observations are not required.
Any omitted window field, an unknown duration, or partial response headers cannot clear a previous block.
All-null responses carrying only credits and supplementary monthly-only readings also cannot establish recovery.
The proxy checks the stored credential again before applying a delayed response. An unreadable file
or replaced bearer cannot update the usage cache, release the lock, or quarantine the new credential,
even for the same account with no second quota read.
Its parsed ordinary usage can still be returned to the requesting caller, without shared-state updates
or recovery evidence. The account card shows the published cached usage, keeping its quota aligned
with the lock status; Direct provider quota omits an unpublished response and its older cached report. Conflicting account
identities and stale 401/403 replies retain the current
cached info and cannot clear or set the current account's reauthentication state.

Responses to requests sent with the identified main credential refresh its cached
usage from their quota headers, whether the proxy substituted the stored credential or
the caller sent the same credential itself. A response is applied only if that
credential is still the observed main credential when it arrives; a caller-owned
credential for another account or workspace never updates the main account's usage.

The persisted option is `"codexMainAccountHardLock"` in OpenCodex's `config.json`. An absent key or
`true` means on; only an explicit `false` turns it off, and that is what switching the setting off
stores. The default changed here: the policy used to be opt-in and the old switch removed the key
when it was turned off, so an install that had switched it off now reads as on. If you want the old
behavior, switch it off once to record the opt-out. Protection covers new requests using the
identified main account, not the last 2% itself: already-running requests, unmatched caller-owned
keyring credentials, and traffic outside the proxy can still spend quota. Added accounts and other
providers remain available.

With protection on, an owned startup restores the main credential's in-memory identity
binding after native-profile recovery and cleanup, so a persisted policy block survives a restart.
Caller-owned Direct, exact-main, main-fallback, and main-pin requests can briefly receive 503
while that binding is pending; healthy stored Pool accounts stay eligible throughout. No
credential is read from a foreign or unconfirmed service home for this initialization.

While this policy blocks main, Luna Reserve on that account is blocked too. Staying below ordinary
quota exhaustion may prevent Reserve activation. Disabling the switch restores normal local
handling, not additional upstream entitlement. Use the account quota refresh action to obtain a
fresh observation; no reset credit is consumed automatically.

### Luna Reserve alongside routed models

The optional [authless Desktop mode](/guides/codex-integration/#authless-codex-desktop-opt-in)
keeps Desktop's native Reserve-only picker gate inactive. It also disables Desktop's automatic
Reserve handling: Reserve is an explicit model choice, not an automatic fallback.

Keep the built-in OpenAI provider enabled in ChatGPT-forward mode, enable the account model picker,
and configure a public selector for the stored main account. With the Reserve setting
(`codexReserveEnabled`) enabled on a loopback bind, `ocx sync` includes `<main-selector>/gpt-reserve` alongside routed provider models. A bare
`gpt-reserve`, an added-account selector, and API-key model discovery are not added to the catalog.
The Reserve setting is ignored for remote-client routing or a listener that needs an admission header.
When public and local listeners run together, Reserve compatibility applies only to requests admitted
by the local listener. An authenticated public request stays on the normal path even if it originates
from the same machine; request headers cannot select the local policy.

Enable Reserve with `ocx system settings --reserve on` (or `"codexReserveEnabled": true` in
`config.json`), run `ocx sync`, then fully quit and reopen Codex Desktop so it reloads the rewritten
catalog. Authless Desktop mode (`--desktop-authless on`) is a separate choice; see the
[canonical authless Desktop workflow](/guides/codex-integration/#authless-codex-desktop-opt-in).

Earlier versions enabled Reserve through the authless switch. An existing install keeps what it had:
The first start of this version copies the authless value into `codexReserveEnabled` once and
records `codexReserveMigration`; until then Reserve follows authless. After that the two settings move independently, and removing `codexReserveEnabled` turns Reserve off rather than following authless
again. Enabling the setting grants no entitlement; the checks below still decide every request.

Each compatibility request checks a credential-bound server authorization, cached for at most
60 seconds. OpenCodex sends the Reserve capability header on an owned main-account usage read and
requires ordinary usage to be disallowed, the Luna Reserve banner, and exactly one allowed Reserve
bucket. Missing, denied, stale or mismatched evidence refuses the request; it does not switch accounts
or silently use ordinary Luna. Passive usage can revoke authorization but cannot create it.
Global cooldown, pause, reauthentication and the main-account hard lock still apply, subject to the bypasses described above. Changing the lock does not grant server entitlement.
This compatibility path supports conversation requests and compaction, not Reserve as a vision or
web-search helper or a standalone search-relay model. Choose another model for those helpers.

The picker prefers actual Reserve metadata. When none has been observed, it uses an explicitly marked
Luna metadata adaptation, following Desktop's Reserve-or-Luna preset mapping. A visible entry is not
proof of availability. Desktop source and fixture-backed paths were checked; a live Reserve-active
account was not used to validate this compatibility path.

### `ocx account <subcommand>`

List and switch provider accounts and API-key pools through the running proxy. The shipped help
surface is:

```text
Usage: ocx account <list|history|low-quota-events|quota|diagnostics|failover|current|use|clear|refresh|auto-switch|alias|preserve-signed-in|priority|pause|resume|pause-exhausted|reset-affinity|routes|pool|credits|use-remaining|quota-activation|login|reauth|code|cancel|remove|clear-cooldown|probe|add-key|import|import-orca|agy|reset-credits|grok-reset-coupons|anthropic-reset-grants|main> ...

list [provider]     Codex account pool, OAuth accounts and API keys (identifiers shown masked as the API returns them).
history openai <pool-account-id> [--limit <1-200>]  Recent quota observations for one Codex pool account.
low-quota-events [--limit N]  Recent notices and pause saves.
quota [provider] [--refresh]  Refresh provider reports globally before filtering when requested.
diagnostics <provider>  OAuth eligibility and cooldowns.
failover openai [status|<0-20>]  Read or set the transient-failure threshold.
pool <provider> [--strategy NAME] [--sticky N]  Read or edit pool settings.
agy [status|list] | add [name] | login <name|default> | use <name|default> | remove <name>  Antigravity CLI accounts.
current <provider>  Show the active account or key.
use <provider> <id|alias|main|auto> Switch the active credential; 'main' selects the Codex App login, 'auto' clears the selection unless an account carries that id.
clear <provider>  Clear the manual Codex account selection unconditionally.
refresh <provider>  Force-refresh Codex or provider quota reports.
auto-switch <provider> <on|off|status|threshold N>  Control the Codex or generic OAuth pool threshold.
alias <provider> <id|alias> <display-name|->  Set or clear an account's display name; '-' clears it.
pause <provider> <id|alias|main>  Hold an account out of automatic selection.
resume <provider> <id|alias|main>  Return a paused account to automatic selection.
pause-exhausted <provider>  Pause every account whose quota is spent.
clear-cooldown <openai|anthropic> <id|alias|main>  Drop a cooldown the proxy set after an upstream failure.
reset-affinity <anthropic|anthropic2> [--json]  Confirm all session bindings are cleared, even with no accounts; selection and pause state stay unchanged. Run on the Home; a Remote Link Child names the Home and sends no request.
priority <provider> <id|alias|main> [first|earlier|normal|later|last|-100..100|reset]  Selection order; omit the value to read it.
remove <provider> <id|alias|main> --yes  Remove a stored account or key after an existence check.
add-key <provider> [--label <label>]  Add a key read only from piped stdin.
login/reauth/code/cancel  Run browser or manual-code auth from a headless shell.
reset-credits <id|main> [--confirm-account] [--json]  Inspect Codex reset credits.
grok-reset-coupons [<id>] [--json]  Inspect Grok reset coupons.
import <provider> --format <format> (--file <path>|--stdin)  Import credentials from a named external format.
import-orca --source <dir> --registry <file> [--apply]  Preview or apply imports from Orca-managed Codex homes.
main <doctor|list|register|add|reauth|switch|recover>  Manage the Codex App login the pool calls 'main'.
Switching the active account takes effect immediately; running threads move on their next request, and in-flight requests keep the account they captured.
A selection-order change applies from the next unbound request and never moves a bound thread.
```

Account subcommands require the proxy to be running and auto-resolve its recorded runtime port,
except `import-orca`, whose preview is local-only and whose `--apply` requires the proxy to be stopped,
and `agy list|add|login|use|remove`, which also work without one.

Every account subcommand uses the same exit codes.

| Code | Cause |
|---|---|
| 0 | The operation succeeded |
| 2 | The command was refused before it did anything: a missing, unknown or invalid argument, an unknown provider, a missing `--yes`, an alias that names several accounts, or unusable local input such as an empty stdin |
| 4 | The named account or key does not exist (HTTP 404) |
| 5 | Conflict (HTTP 409), an Antigravity label that is already taken, or an Antigravity sign-in that is already open |
| 1 | Anything else, such as an unreachable proxy, an API failure or an unconfirmed result |

A few commands add their own outcome, such as exit 3 from `resume --if-healthy`. With `--json`, exit 2 prints one object
on stdout and no usage text on stderr. When the CLI itself finds that a name matches no account, the object has
`code: "account_not_found"` and the exit code is 4. For `list`, `quota`, `diagnostics`, `low-quota-events`, `pool`, `auto-switch` and `failover`, JSON failures include
`ok: false`, `error`, `reason`, `hint` and `status`. A missing HTTP status is null. Other operations may report errors on stderr.

```json
{
  "ok": false,
  "code": "invalid_arguments",
  "error": "Threshold must be an integer 0-20",
  "reason": "invalid_arguments",
  "hint": null,
  "status": null,
  "usage": "ocx account failover openai [status|<0-20>] [--json]"
}
```

`usage` is omitted when the refusal is about a value and the syntax was right.

Credential fields are displayed exactly as the management API
returns them (including its masking); raw API keys and OAuth tokens are never returned. Display
conveniences are synthesized client-side, same as the dashboard: `main` is the CLI alias for the
Codex App login in the `openai` account pool, OAuth accounts without an email appear as `Account N`,
and the plan/label column falls back across plan, masked email, label, and masked key.

`--json` account rows use this common shape (optional fields are omitted when unavailable):

```json
{
  "provider": "openai",
  "type": "codex | oauth | api-key",
  "id": "__main__",
  "label": "plus",
  "email": "m***@example.com",
  "plan": "plus",
  "masked": "sk-ab****wxyz",
  "priority": 0,
  "active": true,
  "needsReauth": false,
  "quota": null
}
```

### `ocx account import-orca --source <orca-data-directory> --registry <orca-data.json> [--apply] [--json]`

Reuse local Orca-managed Codex logins without another browser login. The source
directory must contain `codex-accounts/<account>/home/auth.json`. Supply the Orca
data directory and the chosen profile's `orca-data.json` explicitly. Only accounts
registered in that profile are considered; leftover or removed account homes are
not imported. Each home must carry Orca's matching `.orca-managed-home` marker.
The command does not scan unrelated homes or remote hosts.

```powershell
# Windows: preview only; no account is registered.
ocx account import-orca --source "$env:APPDATA\orca" --registry "$env:APPDATA\orca\profiles\local-default\orca-data.json" --json

# Finish active proxy requests and stop the proxy before applying.
ocx stop
ocx account import-orca --source "$env:APPDATA\orca" --registry "$env:APPDATA\orca\profiles\local-default\orca-data.json" --apply
ocx start
```

Older Orca profiles may use `orca-data.json` directly under the data directory.
On other platforms, pass the local Orca data directory and profile registry with the same layout.
The importer skips identities already present in the native main login, account
pool, or credential store, including duplicates within the source. This deliberately
uses the ChatGPT account ID as a conservative bucket: separate members sharing a
workspace account ID are skipped too, not merged or individually imported. Repeating an
import preserves existing accounts. If an earlier import stopped between saving
credentials and registering the pool row, retry can finish that registration with
the same ID only when its untouched pending record still matches the source. Invalid
entries are counted by fixed reason code. A mixed result with at least one eligible
account exits successfully; a result where every discovered entry is invalid exits
nonzero. Output contains counts and reason codes, not emails, account identifiers,
paths, or tokens.

**Orca retains refresh ownership.** OpenCodex stores a read-only source link and
an access-token snapshot, never Orca's refresh token. When resolving credentials,
it reads the source again and verifies that it still belongs to the imported
identity. Orca must keep that login available and refreshed. Missing, malformed,
expired, or identity-mismatched source credentials fail closed; OpenCodex does not
fall back to the old snapshot or refresh the source login. This is a local link,
not a portable export or a transfer of refresh ownership.
Requests already sent upstream keep the credentials they captured.

New accounts are registered as **validation pending**. After starting the proxy,
open **Codex Auth** and click **Refresh quotas** to authorize the existing model
validation step, which may consume a small amount of quota. Offline import and
JWT parsing do not establish upstream authentication. CLI quota refresh alone
does not perform that validation. The importer never starts or stops either app,
changes Orca files, or changes the active pool account.

### `ocx account list [provider] [--json] [--all] [--quota [--refresh]]`

Stored ChatGPT pool accounts remain listable on hosts without a native Codex home, including in the
dashboard and on account refresh. Listing does not create a Codex home or sign out the native main
account. Disabling the Codex client integration does not disable an existing native login's quota
observation; invalid explicit `CODEX_HOME` paths still report a configuration error. Unsafe
`OPENCODEX_HOME` storage reports an error even when the native Codex home is missing.
Default-home resolution also reports errors for files, dangling links, and parent directories that cannot be traversed.

Without a provider, lists the Codex pool, OAuth accounts, and configured API-key pools. Empty
providers are skipped unless `--all` is present. With a provider, lists only that credential family.
When reported, the `CIRCUIT` column and JSON `circuitState` show `open` for a cooldown, `half-open` for a recovery hold
or family restriction, and `closed` for neither. A closed circuit alone does not imply eligibility. A dash or missing field means unknown.
For each nonempty pool the proxy reports, a separate line shows the pool circuit. In JSON, the optional
`pools` array lists `provider`, `kind`, the aggregate `circuitState` and `accountCircuitStates` keyed by visible ID.
Pool membership can exclude paused accounts, accounts that need reauthentication and disabled keys.
Their own rows can still show a cooldown. Older proxies and relayed reads may omit the pool summary.
Human output uses `PROVIDER TYPE ID PLAN/LABEL PRIORITY STATUS` and optional circuit and quota columns; a manually chosen Codex row is marked
`selected`. `PRIORITY` is the signed Codex selection order (`0` when unset) and shows `-` for rows
where ordering does not apply, such as OAuth accounts and API keys. With two stored Kiro accounts,
rate, confirmed monthly-quota, and suspension refusals can rotate to an eligible account
before output; positive cached model-list evidence is preferred among eligible accounts before
the ordinary pool strategy. Reactive rotation is
presence-driven and cannot be turned off — `oauthAccountFailover.enabled: false` declines
pre-dispatch account preference, not refusal recovery, and a provider override takes precedence; `ocx account login kiro`
adds accounts to the pool one at a time. An empty result is still success. `--json`
returns:

```text
{ accounts: AccountRow[], notes: string[] }
```

Codex JSON rows include `slotId` (the registered `id`) and `slotKind` (`native-main` or
`pool`). When the proxy can verify both the upstream account and user identity, it also
includes `upstreamAccountKey` (`uai1_` followed by 64 lowercase hexadecimal characters).
Equal keys within the `openai` provider identify slots for the same upstream user; keep
each slot and its quota state separately. The key is local to this installation and can
change when its administrator token rotates. If it is absent, do not infer a match from
masked email or quota values. Raw upstream IDs, user claims and credentials are not listed.

An empty provider listing names the next command in human output and JSON `notes`:
`ocx account login <provider>` for OAuth/Codex, or `ocx account add-key <provider>`
with a human-controlled piped stdin source for API keys. An empty global listing
points to `ocx account login <provider>` and `ocx help account login`.

Account rows include a validated `health` label and, when recovery is available,
`healthAction`. Human output prints the recovery below the table. Reauthentication
targets the stored account with `ocx account reauth <provider> --id <id>`;
native main uses `ocx account main reauth --device`. Provider verification,
credential conflicts, and pending validation retain distinct guidance.
Codex rows preserve the server's boolean `creditsAfterLimit` in list/current JSON;
human rows show `paid-credits: on` only when permission is enabled. These reads do
not change paid-credit permission.

`--quota` adds a `QUOTA` column with each account's own usage, for providers that support a
per-account probe (Anthropic, Kiro, Google Antigravity, Devin, and Open Design today). It is opt-in because the proxy probes the upstream
once per stored credential; the default listing stays a local read. `--refresh` bypasses the
cached result. An account with no per-account quota shows `-`, and one whose probe failed shows
`unavailable` — blank would read as "no usage" rather than "not measured". `--json` carries the
full breakdown per account, not just the summarized windows.

API-key pools also support `ocx account list <provider> --quota [--refresh]`.
Without `--quota`, their listing does not request a quota probe. The opt-in read
uses each stored key's quota owner; `--refresh` requests fresh evidence from that
owner and may contact the upstream provider. It does not replace stored keys or
read the provider-wide aggregate returned by `account refresh`.

API-key JSON rows preserve `quotaMode` (`probe`, `passive`, `unsupported`),
optional/null `quota`, and `quotaUnavailable` when returned. Public quota can
include custom windows, USD credit balances, Kiro credits and update times, not
only Codex-style percentages. Human output distinguishes unsupported, not
measured, unavailable and actual measurements. Unknown is not zero; observed
zero is retained. Malformed consumed fields or a returned key row without
quota-mode evidence fail rather than fabricate support. An empty pool remains
valid. Keys remain masked.

When a balance is unknown, the row says why in `quotaUnknownReason`:
`no_balance_source` (OpenCodex has no balance reader for this destination),
`passive_not_observed` (a passive provider has not observed usage yet),
`read_failed` (a reader exists and its last read failed), `not_read` (a
reader exists but no read was made, for example on a paused key), or
`not_reported` (the read succeeded and the provider reported no balance to meter). Probe rows
also carry `quotaReadAt`, the time of the last read in epoch milliseconds,
whether it succeeded or failed. Only destinations with a balance reader
(`quotaMode: "probe"`, such as OpenRouter, DeepSeek, Ollama Cloud, Moonshot,
Venice and Abliteration) ever show a value. Human output reads, for example,
`unsupported: balance UNKNOWN (no balance source)` or `probe: mo 12%; read 3
min ago`, and never prints zero for an unknown balance. Older CLIs ignore both
fields, and a reason this CLI does not recognize is dropped. Passive OAuth
accounts with no observation yet carry `passive_not_observed` too, shown as
`UNKNOWN (not observed yet)`.

Google Antigravity rows carry the same `Gem` / `Cla` windows as the provider-level quota, computed
from that account's own credential and Cloud Code Assist project id. The per-account probe always
talks to Google's Cloud Code Assist host through the pinned outbound transport, regardless of a
configured `baseUrl`: a custom base URL is a routing choice for requests, not a second source of
Google's accounting for a stored credential. An account without a project id, or one whose probe
is redirected or fails, shows `unavailable`. When fallback model discovery supplies quota readings,
detailed displays retain up to 256 model diagnostics with distinct bounded labels. These rows do not
affect provider summary headlines, severity, account ranking, routing, or reset notifications.

Devin rows come from Cognition's `GetUserStatus` for that account's own key, sent to its
allowlisted api-server host. If an older credential has no host, the probe uses the configured
provider base URL when allowlisted, or the US default. They show the dated daily and weekly
windows the plan exposes, and a monthly credit window only on a credit-billed plan that reports
a credit balance; an unknown billing strategy uses that credit fallback only if both reset dates
are absent. Expired daily and weekly windows stay hidden without becoming monthly credit quota.
An unlimited balance, or a status with no balance at all, shows no credit window.
Only a rejected key (401) clears a cached reading; other probe failures retain the last reading.

```text
$ ocx account list anthropic --quota
PROVIDER   TYPE   ID        PLAN/LABEL         PRIORITY  STATUS  QUOTA
anthropic  oauth  1278f8da  a***r@examp***.com  -                5h 7% wk 62%
anthropic  oauth  e112f28b  k***1@examp***.net  -        active  5h 9% wk 45%
```

Kiro bills a monthly allowance and reports no shorter window, so its accounts render a `mo`
figure instead:

```text
$ ocx account list kiro --quota
PROVIDER  TYPE   ID        PLAN/LABEL         PRIORITY  STATUS  QUOTA
kiro      oauth  3f0a91c2  a***r@examp***.com  -        active  mo 15%
kiro      oauth  8b24de70  k***1@examp***.net  -                mo 88%
```

`ocx account list kiro` marks an account excluded from automatic selection as
`not-auto-selected(<reason>)`. JSON carries `autoSelectable` and, when false, a closed
`skipReason` (`paused`, `needs_reauth`, `suspended`, `cooldown`, or `quota_exhausted`). An active
singleton or all-excluded pool may still send. Kiro `providerCredits` comes from measured
`meteringEvent` values: the last reading within a physical response is retained, and
separately billed sends add to the request spend. Credits are never estimated from tokens.

With two or more Kiro accounts logged in, request-rate, confirmed monthly-quota, and
confirmed suspension refusals can rotate before output. Monthly exhaustion excludes only
that login until reset or evidence expiry; completed service clears an older verdict.
Quota refusals include the exact `MONTHLY_REQUEST_COUNT` and `OVERAGE_REQUEST_LIMIT_EXCEEDED`
reasons on HTTP 400 or 429. Plans allowing overage can keep serving after the monthly gauge reaches 100%.
Reactive rotation remains available when proactive account preference is off. Accounts are added one at a time —
`ocx account login kiro` hands off to the Kiro CLI and appends the new account to the pool. In the dashboard, Login and Add account also offer Builder ID, Google, and GitHub device login alongside the Kiro CLI choice; native device login adds an account without signing the CLI out.
Users of one organization (IAM Identity Center) profile share its profile ARN, so a Kiro CLI account is identified by that profile together with the email `kiro-cli whoami` reports for the session. Two users of the same organization therefore stay separate accounts, and signing the same user in again updates that user's account. When `kiro-cli whoami` reports no user, the profile alone identifies the account as before. If that profile already has an account with a known user, such a login only refreshes the account whose stored Kiro CLI session it continues; any other login is refused instead of replacing an account, and an Add account login switches the Kiro CLI back to its previous session. Run `kiro-cli whoami` to confirm the signed-in user, then retry. Reauthenticating an account saved before its user was known records the user that signs in, unless that user already has another account of the same profile.
To add an account without the Kiro CLI, use `ocx account login kiro --method builder-id`,
`--method google`, or `--method github`. Open the printed verification URL, enter the user
code, and wait for approval. `--no-wait` prints the flow ID; cancel it with
`ocx account cancel kiro --flow <flow-id>`. Native login only adds accounts. To reauthenticate
one, remove it and add it again. A repeated social profile ARN creates another slot and prints
`duplicate_profile_arn`; the slots each carry their own quota and load state.
Kiro can opt into proactive `least-loaded` placement with `pool.kernel` and account preference enabled.
Proactive model preference also requires that account preference be explicitly enabled globally
or for Kiro; an unset or false setting leaves a healthy active account in place. Model lists are
learned after an account serves, so an inactive sibling may initially have no evidence. A model
ID absent from every cached list is still sent upstream.
Its optional `maxConcurrentPerAccount` cap is a bounded per-account queue: a full selected account
waits up to 250 ms, then returns 503 `account_capacity` with `Retry-After: 1`. The cap is local to
each proxy process and does not move a request; reactive rotation remains available after a refusal.

### `ocx account current <provider> [--json]`

Shows the active account or key. A Codex pool with no manual pin reports the priority-aware
automatic selection: the highest-priority eligible tier is chosen, and the lowest-usage account
within that tier is selected under quota routing; another family with no active credential reports
that state and still exits 0. `--json` returns:

```text
{ provider, type, activeId: string | null, autoSwitchThreshold?: number, account: AccountRow | null }
```

### `ocx account use <provider> <account-or-key-id|alias|main|auto> [--json]`

`auto` clears the manual selection so the pool places work by its own strategy again — unless a Codex account literally carries the id `auto`, which wins by exact-id precedence; `ocx account clear <provider>` always restores automatic selection. Any Codex account can be named by the alias set with `ocx account alias` instead of its id; that holds for `priority`, `pause`, `resume`, `clear-cooldown`, `remove` and `alias` too. For Codex accounts, `auto`, `main` and `__main__` are reserved regardless of case and cannot be assigned as aliases. OAuth and API-key display names keep their existing rules.

Selects an existing Codex account, OAuth account, or API key. For `openai`, `main` selects the Codex
App login. A Codex Pool selection clears affinity and applies to the next request,
including one from an existing visible task. Bindings for requests with a session ID (including normal Codex CLI and App turns and subagents), or session-less requests anchored on their immediate parent, can survive a graceful proxy restart, for up to 24 hours idle, when the final affinity save at shutdown succeeds. Deeper session-less chains and bindings to the Codex App main login stay in memory only and are assigned again after restart; eviction, account removal, re-login, a crash, or an affinity reset can leave a task unbound, while in-flight requests keep their captured account. This controls Pool routing only;
Direct mode keeps using the caller-owned/native main credential. Usage-based proactive switching,
401/403 reauthentication, 429/retry-after cooldowns, exclusion, and pre-output 429/402 failure
recovery may later select another eligible Pool account. Those recovery paths remain active when
usage-based switching is off. OpenCodex replays the conversation after an account change, but the
provider-side prompt cache may be cold. An unknown provider exits 2 and an unknown id exits 4.
On a **401/403**, App login clears that account's process-local affinity and requires reauthentication.
On a **429**, opencodex honors `Retry-After`, starts the account cooldown, clears affinity, and may
rotate the request to another eligible Pool account. These failure transitions remain active with
`autoSwitchThreshold: 0`; that setting disables only usage-based proactive switching.
`--json` returns:

```text
{ ok: true, provider, type, activeId }
```

### `ocx account clear <provider> [--json]`

Clear the manual Codex account selection without resolving an account id, so it works even when an account is literally named `auto`. Codex pools only; other provider types have no automatic selection to restore.

### `ocx account pause|resume <provider> <id|alias|main> [--json]`

Accounts paused by the opt-in [per-provider auto-pause policy](/reference/configuration/providers/#auto-pause-permanently-refused-accounts) use the same commands. Listing shows the fixed pause reason; resume clears it.

Pause or resume one account in the Codex, Anthropic, generic OAuth, or API-key provider pool, including
`google-antigravity`. For the Codex pool, `main` identifies only the built-in Codex account;
OAuth accounts must be identified by id or a unique alias. A paused OAuth account
is excluded from request selection, 429 failover, and proactive token refresh, and cannot be
selected manually. Pausing the active account switches to the next usable account when one exists.
If every account is paused, requests that need that pool return 403 until an account is resumed.

For Anthropic and generic OAuth providers, identify the account by id or by a unique exact or case-insensitive
alias. The JSON response reports the account id, pause state, and active account id.

Anthropic pause applies even when proactive pooling is disabled, including session affinity and
429 successors. It survives restart and reauthentication, preserves credentials and health,
and does not interrupt a turn already sent. Removing the account removes its pause state.
Per-account Anthropic auto-switch thresholds are not part of this control.

Anthropic's automatic pause fallback keeps account order, skips paused accounts and accounts
requiring reauthentication, and excludes Claude Code imports expiring within 60 seconds.
Legacy accounts without a recorded source remain eligible using only their own stored credentials
and normal stored-token refresh; they never adopt CLI-disk credentials. A still-valid Claude Code import with more time remaining
can be selected. Later automatic re-adoption accepts a shared, nonempty access or refresh token.
If both tokens rotate, OpenCodex requires authenticated account UUID proof for both the stored
and imported bearer. It saves that proof privately when available from login, refresh, or profile
lookup; account labels, email, organization and credential-file location cannot substitute for it.

When the old bearer has expired and no bound account proof was saved, automatic recovery may be
impossible. An unavailable profile or unverified rotated pair leaves the stored account unchanged
and does not replay a potentially consumed refresh token. Use explicit login to import the current
Claude Code credential. Import preserves unrelated identityless slots and may create a separate
account; select the intended account and remove obsolete slots only after checking them. A profile
lookup failure can leave a new import identityless, with the same automatic-recovery limitation.

If no permitted fallback remains, quota and live model discovery wait for a usable active account.
You can explicitly select an existing unpaused legacy account with
`ocx account use anthropic <account-id-or-alias>`; its own valid credential and normal stored-token
refresh remain available even when its original credential source was not recorded.

```bash
ocx account pause google-antigravity <account-id-or-alias>
ocx account resume google-antigravity <account-id-or-alias>
ocx account resume anthropic <account-id-or-alias> --if-healthy
```

#### Resume if healthy

An unattended supervisor can run `ocx account resume <provider> <account-id-or-alias> --if-healthy`.
It resumes the account only after a fresh read of that account's own usage succeeds: the WHAM quota
read for a Codex pool account, or the usage read with the stored token for an Anthropic OAuth
account. A pause that [auto-pause](/reference/configuration/providers/#auto-pause-permanently-refused-accounts)
recorded as `oauth_organization_disabled` or `account_permission_denied` is never resumed this way.
An Anthropic token that has expired is not refreshed for the check: the command reports
`credential_expired`, and a new login is the way back. Other OAuth providers and the main Codex
account report `health_check_unsupported`; API-key pools reject the flag. A refused resume exits with
code 3 and prints the reason, or `{ "ok": false, "resumed": false, "reason": ... }` with `--json`.

An explicit login or reauthentication of a paused OAuth or Codex pool account clears a pause that
auto-pause recorded, because that evidence described the credential the login replaced. A pause set by
hand stays until `ocx account resume`.

### `ocx account clear-cooldown <openai|anthropic> <id|alias|main> [--json]`

Drops a process-local failure cooldown without changing stored credentials. Use `openai` for a Codex
pool account or `anthropic` for an Anthropic OAuth account; other providers are rejected. Both forms
accept an account id or unique alias, while `main` is specific to the Codex pool.

```bash
ocx account clear-cooldown anthropic <id-or-alias>
```

The command reports success even when no cooldown is active, with `cleared: false` in JSON. Clearing
an Anthropic cooldown also advances the account generation so an older in-flight quota probe cannot
restore the cleared state or publish stale quota-derived eligibility afterward.

An Anthropic 429 quota cooldown that names its rejected usage windows also lifts on its own. For
enabled OAuth instances, the proxy re-reads the account's usage on its background sweep (about once a
minute, backing off to every ten minutes while the window stays spent) and returns the account to
selection as soon as every rejected window shows headroom, for example after a reset spent in the
Claude app or a plan upgrade. A 429 that names no window is matched to the window its first re-read
finds spent; if that read finds every window open, usage does not explain the refusal and the
cooldown is kept until its deadline. `clear-cooldown` remains the manual override for both.

### `ocx account refresh <provider> [--json]`

For the Codex pool, use `ocx account refresh openai [--json]`. It force-refreshes account quotas and
prints available weekly/monthly percentages and reset times; missing quota data is reported as
unknown, not 0%. Its JSON envelope is `{ accounts: AccountRow[] }`, with `quota` on each Codex row.

For OAuth and API-key providers, this force-refreshes the provider quota-report endpoint; it is not a
token re-login or a plain account-list re-read. `--json` returns
`{ provider, report: ProviderQuotaReport | null }`. A provider with no supported quota report prints
`no quota report available for <provider>` and exits 0. An unknown provider exits 2 and
management-API failures exit 1; an upstream quota probe that fails or times out degrades to a null or stale report
instead (exit 0), matching the dashboard's quota bars.

### `ocx account quota [provider] [--refresh] [--json]`

Shows the same `ocx.unified-quotas/1` snapshot and table as `ocx quota`. Use `ocx account quota openai`
for Codex or omit the provider to see all readings. This replaces the old Codex-only `quotas` map.
The default read is passive. The CLI checks a named provider against the running proxy before refreshing. Unknown or disabled names exit 2. **Refresh updates provider reports globally**, even when the provider argument
filters the output. A Remote Link Child can read its Home's snapshot but cannot request a refresh.

### `ocx account diagnostics <provider> [--json]`

Shows the same passive OAuth diagnostics as `ocx inspect accounts --provider <provider>`.
Use `ocx account diagnostics xai` to check automatic selection, model eligibility, cooldowns, in-flight requests
and the last refresh outcome. Run it on the proxy host.

### `ocx account low-quota-events [--limit N] [--json]`

Reads recent Codex notifications and pause saves from the running proxy's memory, newest first.
The default is 20 events. The limit accepts non-negative integers, including 0, and is capped at 100.
JSON returns `events` with account ID, window, percent used, reset time, delivery type, status and timestamp.
Timestamps are epoch milliseconds. An unknown reset time is null. Reading events triggers no notification.

### `ocx account failover openai [status|<0-20>] [--json]`

Reads or sets how many consecutive transient failures make new sessions move to another Codex account. A write
applies to the running proxy at once, is saved as
[`upstreamFailoverThreshold`](/reference/configuration/providers/), and is confirmed by reading it back. `0` turns this
failover off and the default is `3`. `--json` returns `{ ok, provider, upstreamFailoverThreshold, enabled }`.

On a Remote Link Child, `ocx account failover openai status` (also with `status` omitted) and
`ocx account auto-switch openai status` read the Home’s thresholds through `GET /api/codex-auth/active`.
Run policy changes on the Home. The Child cannot access `/api/pool/settings` over the relay.

### `ocx account agy [status|list] [--provider <id>] [--refresh] [--json]`

Shows the Antigravity CLI accounts of the running proxy: each login address and plan when the CLI reports them (masked
unless `privacy.maskEmails` is `false`), the account strategy, the accounts in use, running cooldowns
and the quota left in each model group. A slow first reading prints as `checking`. `--refresh` reads again and waits.
`--provider` picks the provider whose settings apply when several use this adapter. The proxy must run on this machine,
on macOS or Linux.

`status` and `list` print the same report. When no local proxy can answer, for example while none runs or on a connected
client, a Remote Link Child or a proxy reached through another address, `list` prints the names saved on this machine, says so on stderr and exits 0; its JSON is then `{ source: "local", names, selected, signedOut }`. A signed-out account stays listed.

`agy add [name]`, `agy login <name|default>`, `agy use` and `agy remove` manage the accounts, as described for
[Antigravity CLI](/guides/api-key-catalog/). `agy login` signs in again to an account that exists and exits 5 while another
sign-in for it is open.

### Accounts of CLI-backed providers

These providers keep each account as a separate sign-in on the machine that runs the proxy. Their commands
need a running proxy on this machine, so a connected client and a Remote Link Child refuse them. All except
`grok-legacy-oauth` also need a standalone proxy that listens on `127.0.0.1` or `::1`. A proxy in the hub role or on
another address refuses those with `local_only`.

| Command | Provider | Actions |
| --- | --- | --- |
| `ocx account codex-app-server` | Codex (App Server) | `list`, `add`, `use`, `label`, `remove`, `quota` |
| `ocx account grok-acp` | Grok Build (ACP) | `list`, `add`, `use`, `label`, `remove`, `quota` |
| `ocx account grok-legacy-oauth` | xAI Grok (Legacy OAuth) | `status`, `login`, `cancel`, `quota` |
| `ocx account claude-cli` | Claude Code (SDK) | `list`, `add`, `use`, `label`, `remove`, `refresh-quota`, `settings` |
| `ocx account vibe-acp` | Mistral Vibe (ACP) | `list`, `add`, `use`, `label`, `clear-cooldown`, `remove`, `settings` |

Without an action, the first one runs. `ocx help account <command> <action>` prints the arguments.

```bash
ocx account codex-app-server add work --label "Team A"   # prints the sign-in command to run next
ocx account codex-app-server use work
ocx account codex-app-server quota work --json
ocx account claude-cli settings --strategy least-used
ocx account vibe-acp settings --strategy pinned --pinned-profile account-2
```

- **Names and labels.** A name is lowercase, starts with a letter and has up to 32 letters, digits or hyphens.
  `codex-app-server` and `grok-acp` need one; `claude-cli` and `vibe-acp` choose `account-2`, `account-3` and
  so on when you give none. `vibe-acp` makes the name from `--label`. A label is optional, and `label <name> -` clears it.
  `default` is the CLI's own sign-in. It cannot be removed, and `codex-app-server` does not offer it.
- **Signing in.** `add` creates the account and prints a command such as `CODEX_HOME='...' codex login`. Run it
  yourself on the proxy host. The sign-in stays with that CLI, in the account's directory or, for Claude on macOS, the
  Keychain. OpenCodex opens the Codex sign-in file to tell a ChatGPT sign-in from an API key. It reads the Claude
  sign-in to tell accounts apart and to ask Anthropic for their usage. For Grok and Vibe it only checks that a sign-in
  file exists.
- **Email addresses** are masked unless `privacy.maskEmails` is `false`, also in `--json`.
- **ChatGPT sign-ins do not rotate.** `codex-app-server use` takes one name. OpenCodex never moves this provider to
  another account on its own, also when a limit is reached.
- **xAI Grok (Legacy OAuth).** `login` prints a URL and a code and waits until you confirm them in a browser. With
  `--no-wait` it returns at once, which `--json` requires; follow it with `status --flow <flow-id>`. `quota` falls back to
  the monthly allowance unless you add `--no-monthly-fallback`. An account in Legacy Privacy Mode is reported as not
  eligible.
- **Removing.** `remove` deletes the account's directory with its sign-in and needs `--yes`.

`--json` prints the proxy's answer. Exit codes are 0 for success, 2 for arguments the command refuses before it sends
anything, 4 for an unknown account, 5 for a conflict such as a taken name or a pinned pool, and 1 for any other failure.
A quota read that finds a missing sign-in or an ineligible account exits 0 and says so in `status`.

### `ocx account probe google-antigravity [id|alias] [--json]`

Read-only per-account check for Google Antigravity. Each account gets one
`retrieveUserQuotaSummary` request with its own stored access token, under the CLI fingerprint, and
the result is classified as `ok`, `rate_limited`, `verification_required`, `suspended`,
`permission_denied` or `error` (with the HTTP status and a recognized reason code). Two outcomes are decided
locally and send nothing: `paused` (the account is paused; resume it to test it) and `token_expired`
(the stored token has expired). The probe never refreshes a token, never writes the auth store and
never changes pause, active, cooldown or health state. The dashboard's **Test** and **Test all**
buttons on the Antigravity account quota table call the same endpoint, `POST /api/oauth/accounts/probe`.
The table shows each account’s plan, quota consumed by pool, reset times, and account actions.
If a quota refresh fails, the table keeps the cached quota and shows the failure and read times.
A batch runs up to four checks at a time. Wait for the current check to finish before starting another.

### `ocx models discover <provider> [--json]`

Runs the provider's live model discovery now instead of waiting for the next scheduled refresh, and
prints how many live models it saw and which ones are new. It is the same action as **Discover now**
under the provider's settings (`POST /api/model-discovery/refresh`). If discovery is already running
for that provider, the action reports it is in progress (HTTP 409, `discovery_in_progress`) without
contacting the provider. For 30 seconds after a failed fetch, the action reports that failure
and keeps the last good list without contacting the provider again. The separate Codex catalog
sync can pick up the refreshed list. Providers without live discovery report that discovery is off.

### `ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]`

Controls the `openai` Codex pool threshold or stores a threshold for a generic OAuth pool. `on` stores 80%, `off` stores 0%, and `threshold <n>` accepts integers from 0 to 100. API-key providers and invalid values are rejected.

For generic OAuth, saving a threshold leaves the proactive selection setting and recovery after a 429 unchanged.
Only `fill-first` uses the threshold. It requires `pool.kernel` (on by default), proactive selection
and at least two unpaused accounts that need no reauthentication. The provider’s
`oauthAccountFailover.enabled` overrides the global setting. If both are absent, proactive selection is off.

When measured usage reaches the threshold, the pool may choose another eligible account.
The default is 80%. Explicit `0` disables usage-based switching. Unknown usage alone never triggers a switch.

Generic OAuth `status` and updates report the server’s confirmed values. In `--json` output,
`poolEnabled` is the stored provider override (`null` means inherit). `inert: false` means the kernel
is on, `true` means off, and `null` means its state is unknown. `enabled` is true only for a positive
stored `autoSwitchThreshold` with `inert: false`. An unset threshold (`null`) therefore reports
`enabled: false` even when `fill-first` can use 80%. These fields do not show whether the current
request used the threshold.

```text
openai: { provider, autoSwitchThreshold: number, enabled: boolean }
generic OAuth: { provider, autoSwitchThreshold: number | null, enabled: boolean, poolEnabled: boolean | null, inert: boolean | null }
```

### `ocx account auto-switch anthropic … --account <id>`

For Anthropic OAuth, use `ocx account auto-switch anthropic threshold 90 --account <id>` (integer 0–100), `off --account <id>` (0), `on --account <id>` (80), `inherit --account <id>` (reset), or `status --account <id>` (read-only); append `--json` for structured output. The account card offers the same custom-threshold toggle. Missing/null inherits `anthropicAccountPool.autoSwitchThreshold` (default 80); 0 disables usage-driven switching for that account, not pause or reactive 429 recovery. Overrides survive restart and re-login and are removed with the account. With pooling enabled, quota, fill-first, and unbound round-robin placements compare each candidate against its own threshold in the selected quota window (round-robin first prefers candidates passing both the weekly 5-hour and model-exhaustion filters, falls back to window-available candidates if the model filter leaves none, and widens to all eligible accounts only if the window filter also leaves none, then skips accounts at or over their effective threshold within that set while any has headroom — treating effective 0 and unknown usage as headroom — and falls back to that set when none does; in weekly mode an effective 0 also skips the 5-hour exhaustion exclusion, while model-exhaustion filtering still applies). Manual/affinity precedence, identity-less round-robin/fill-first behavior, 429 failover ring order, `reset-near-weighted` fixed cutoffs, unknown-quota fallback and all-drained fallback remain unchanged; disabled pools ignore these thresholds. Model-route allowlists still constrain every candidate.

### `ocx account preserve-signed-in openai [on|off|status] [--apply-to-bound] [--json]`

Opt in to **use other eligible accounts first and keep the signed-in ChatGPT/Codex Desktop
identity as fallback**. A bare invocation or `status` reads the running proxy's policy, affected
entry IDs, manual pin and next unbound choice. `on` persists `codexPreserveSignedInAccount: true`;
`off` restores your existing custom account order without rewriting any priorities.

The reserved group includes native `__main__` and ordinary pool entries with the same selected
ChatGPT account/workspace **and** normalized member email. Sharing a workspace alone is insufficient.
The group follows the latest physical login observed by the proxy's native-login lifecycle;
no incoming request credential can define it. If member/workspace evidence is unavailable,
`identityKnown: false` reports that only main can be identified. Status obtains a fresh owned
observation; a busy or unreadable native profile returns 503 without applying the change.

All four Codex strategies prefer other identities with quota headroom, preserving custom order
within each group. Reserved entries remain fallback when preferred tiers drain. **Fallback can
consume the signed-in quota**, subject to existing model access, pause, cooldown, reauthentication,
hard-lock and paid-credit consent checks. This policy does not grant paid-credit consent.

Healthy existing bindings stay in place, and manual pins and exact account-qualified model routes
override the preference. To apply it to ongoing work, run:

```bash
ocx account preserve-signed-in openai on --apply-to-bound
```

This explicitly releases only affected bindings and any affected manual pin for the **next request**;
in-flight requests keep their captured account. Unrelated bindings and pins remain. Moving work may
lose its warm prompt cache, and account-scoped uploads or continuation state can prevent a move.
`codexAccountPriorityFailback` remains a separate opt-in, with its existing quota-strategy,
positive-threshold and fresh-observation conditions; it can also move work toward a preferred group.

For **never use this identity through the pool**, use `ocx account pause openai main` instead:
linked pause excludes main and matching pool entries without changing the desktop login file.
Only requests that reach OpenCodex are controlled. This does not unlock an already-disabled
desktop composer or promise to fix client-side quota gating.

### `ocx account priority <provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]`

Reads or sets one pool account's selection order: **higher is used earlier**, the default is
`0`, and the range is `-100` through `100`. The `openai` Codex pool and the Anthropic OAuth pools
(`anthropic`, `anthropic2`) are ordered; other providers exit 2. The paragraphs below describe the
Codex pool. For an Anthropic pool the command takes an account id or alias, and, while the pool is enabled, the order applies
to new sessions and recovery picks: a session already bound to an account, a manual selection, and
a strict model route are unaffected, and no pin is released. `main` targets the Codex Desktop login, which is ordered like any other pool
account. `ocx account priority openai main last` lowers only that entry; use
`preserve-signed-in` above to reserve its matching ordinary pool entries too.

Preset words stand in for small integers: `first` is `+2`, `earlier` is `+1`, `normal` is `0`,
`later` is `-1`, and `last` is `-2`. `reset` returns the account to the default and drops its stored
entry. **Omitting the value reads** the current order instead of writing one.

Ordering picks which accounts are considered first, not which are usable: selection still runs among
eligible accounts, taking the highest order tier that still has quota headroom and leaving
`accountPoolStrategy` to choose inside it. Pause, cooldown, and reauthentication are unaffected.
Changes apply from the **next unbound request**, not only from newly started sessions: preemption moves
an unbound request up as soon as a higher order regains headroom. Threads already bound to an account
normally keep it until that account is drained; a reauthentication failure or a quota cooldown still
releases the binding immediately. A transient-failure streak (5xx and other non-quota failures
reaching `upstreamFailoverThreshold`, default 3) no longer deletes a live binding: the request is
served by another account while the binding is kept, and the task returns to its own account as soon
as that account serves again. If the account is still failing after 10 minutes the binding is
released normally. This hold is independent of `pool.cacheAffinity`. Any accepted write also releases a manual
"use this account now" pin, on whichever account held it, including a write that stores the
order an account already had — this is the only way to clear a pin while keeping the account
that is currently selected. (Clearing the active account through the management API releases a
pin too, but it drops that selection along with it.) An unreachable proxy exits 1, an
unknown account id 4, and a value outside the accepted set 2. `--json` returns:

```text
{ ok: true, provider, id, priority: number, preset: string | null }
```

### `ocx account login|reauth|code|cancel ...`

Run browser-based or manual-code account authentication from a headless shell. Use
`ocx account --help` for the provider-specific command shape. If a Codex account login is saved but
its validation or model-catalog refresh remains pending, both human and JSON modes exit 1.
The saved login remains visible; do not restart authentication just because follow-up work is pending.
Human output prints fixed `ocx sync` recovery guidance on stderr for a pending catalog.
`--json` keeps stdout parseable and preserves the pending flags without the human warning.

The new login options are flow-specific:

| Flow | `--open-browser on\|off` | `--add-account on\|off` |
| --- | --- | --- |
| Fresh ordinary provider OAuth | Supported for browser-capable providers | Supported; omitted defaults to adding an account |
| Ordinary provider reauth | Browser-capable flows only | Rejected; omission retains reauth behavior |
| Codex browser login | Supported | Rejected |
| Codex device, xAI device authorization, or native device-only kimi/nous/github-copilot | Rejected | Rejected for Codex; ordinary OAuth rules for other providers |
| Native Kiro `--method` | Rejected | Rejected; this flow is add-only |

Explicit add-account off permits the existing import preference; it does not
remove an account. Omission preserves previous CLI defaults. The operator must
complete browser/device verification. Keep `flowId`, account ID and verification
code separate; a returned device grant is not a successful browser launch.
`--no-wait --json` reports the handoff, not completed login. Preserve pending,
expired, cancelled, validation-pending and catalog-pending state; never silently
restart a flow, capture credentials or complete verification for the operator.

In browser mode, `ocx account login openai --code -` requests cancellation of the browser flow if the pipe is empty or the stdin read times out. If the proxy cannot confirm cancellation, the CLI reports the flow ID when available.

When the proxy uses `codexAuthMethod: "device-only"`, the CLI refuses `--code` before reading stdin and refuses `--json` without `--no-wait`. In either case, it attempts to cancel the device grant started by the proxy. Use `ocx account login openai` for interactive device login or `ocx account login openai --no-wait --json` for a JSON handoff.

`ocx account login openai --device` runs OpenAI's device-code login instead of the browser
callback. Use it when the proxy host has no browser, or when nothing can reach its
`localhost:1455` — a container, a VPS, or any hub reached over SSH:

```bash
ocx account login openai --device --no-wait --json
# Read the returned flowId, URL and deviceCode; the operator completes verification.
```

Open that URL on any other machine, enter the short code, and the login completes. Without
`--no-wait` the command polls until you finish; for the Codex pool that window is the 15-minute
device grant rather than the 5 minutes a browser login allows, because the point is that you
walk away to another device.

`ocx account login xai --device` starts xAI's device authorization instead of its
`127.0.0.1:56121` callback. It prints the verification URL and a short code to confirm in any
browser, polls once per provider interval, and finishes on its own with nothing to paste. The
deadline comes from xAI's `expires_in` on that authorization response, so treat the window as
provider-issued rather than fixed, bounded to 30 minutes and to a poll no faster than once a
second; an expired grant is reported, not retried. If xAI answers a poll with `429` or a `5xx`,
its `Retry-After` sets that one wait instead of the interval, still inside the grant deadline. A
redirect on either device request is refused rather than followed, and fails the login at once
as an authentication failure instead of being retried as a network or code problem. `kimi`,
`nous`, and `github-copilot` accept the flag as a no-op because their only login is already a
device flow; a provider with no device grant rejects it. A device login has nothing to paste, so
`--device` with `--code` is refused. For xAI device login, `--json` requires `--no-wait`:
`ocx account login xai --device --no-wait --json` returns one JSON handoff with the
verification URL, short code and flow ID. Complete authorization in a browser; the proxy
continues the login in the background. Cancel that specific attempt with
`ocx account cancel xai --flow <flow-id>`; omitting `--flow` cancels the latest attempt.

The dashboard does not expose a provider's device grant this way. On the add-account modal the
**"Don't open a browser on the proxy machine"** checkbox only stops the proxy from launching a
browser: it keeps the flow's own protocol, still in `callback` mode, and you complete the
returned authorization URL yourself. Choosing a device flow is a separate, explicit control where
one exists — the Codex account modal has a **Device code login** entry, and native Kiro device
login is started from its own panel — never from that checkbox. There is no dashboard control that
starts xAI device authorization, so use `ocx account login xai --device` for it.

### `ocx account remove <provider> <id|alias|main> --yes [--json]`

This guarded, non-interactive deletion requires `--yes`. Before deleting, it verifies that the id
exists; a missing id exits 4 without sending DELETE. The main Codex App login cannot be removed, so
`remove openai main --yes` is refused. After deletion, the family is read again: removing the pinned
Codex account clears the pin and returns to automatic selection; OAuth promotes the first remaining
account or reports none; API-key pools promote the first remaining key or report none. `--json`
success and failure shapes are:

```text
{ ok: true, provider, id, removedActive: boolean, promotedActiveId: string | null, catalogRefreshPending?: boolean }
{ error: string } // stderr: the proxy or the deletion failed, exit 1, or 4 and 5 for HTTP 404 and 409
{ ok: false, code: "invalid_arguments" | "account_not_found", error: string } // stdout, exit 2 or 4
```

`catalogRefreshPending` is present on Codex removals only. When it is `true`, the account deletion is
already saved; human output prints generic `ocx sync` recovery guidance on stderr and still exits 0.
OAuth-account and API-key removal envelopes do not gain this field.

### `ocx account add-key <provider> [--label <label>] [--json]`

Adds and activates a key for an API-key provider. The key is read only from non-TTY piped/redirected
stdin; interactive TTY input, empty input and OAuth/Codex providers exit 2, and API failures exit 1. The key is
never echoed, including when it appears inside a label. Prefer a secret manager or a here-string:

```bash
ocx account add-key openrouter --label personal <<< "$OPENROUTER_API_KEY"
security find-generic-password -w openrouter | ocx account add-key openrouter --json
```

`--json` returns `{ ok: true, id: string | null, label?: string }` and never includes the key.

### `ocx account reset-credits <id|main> [--confirm-account] [--json]`

Inspect Codex reset credits. Inspection works with an admin token.

```bash
ocx account reset-credits main --confirm-account --json
```

To redeem, open **Reset Credits** for the account in the OCX dashboard. The read-only `--confirm-account` option requires an `accountReceipt` for the inspected account; if the server cannot supply one, inspection fails. A receipt does not authorize spending.

After a confirmed reset, refresh usage to check availability rather than spending another credit. See the [management API recovery contract](/reference/management-api/#codex-authentication-delegation).

### `ocx account grok-reset-coupons [<account-id>] [--json]`

Inspect remaining Grok reset coupons and their validity windows. Omit the account ID to inspect the selected xAI account. Inspection works with an admin token.

```bash
ocx account grok-reset-coupons
ocx account grok-reset-coupons acc_xai_01 --json
```

To redeem, open **Providers > xAI Grok > Accounts** in the OCX dashboard and select the account’s ticket badge.

### `ocx account main <subcommand>`

Manage named native Codex main-login profiles without changing OpenCodex account-pool routing:

```text
ocx account main doctor [--json]
ocx account main list [--json]
ocx account main register [label] [--json]
ocx account main add [label]
ocx account main reauth --device [--no-wait] [--json]
ocx account main reauth status --flow <id> [--json]
ocx account main reauth cancel --flow <id> [--json]
ocx account main switch <profile-id-or-label> --yes [--json]
ocx account main recover [--rollback --yes] [--json]
```

Labels are optional. A profile added without one is named `account-N`, using its position in the list or the next free
number, and `register` without a label keeps the name of a login that is already registered. `list` and the receipts of
`register`, `add` and `switch` show the login address of each profile. It is masked unless `privacy.maskEmails` is
`false`, and left out when the operating-system credential store or the stored login cannot be read. The address is
read from the encrypted login each time and is never stored in plain text.

An empty native-profile list suggests `ocx account main register` in human output and JSON `notes`, because `add`
needs the current login to be registered first.

`ocx account main reauth --device --no-wait --json` writes one JSON object to stdout on success, without the human-readable `follow up:` line. Use its `flowId` with `ocx account main reauth status --flow <id> --json` to check progress.

Each mutating command reports the canonical effective `CODEX_HOME` returned by the running proxy.
This path can differ from the caller's `CODEX_HOME`; commands that support JSON expose the same
value as `effectiveCodexHome`.

Version 1 supports file-based Codex authentication, encrypts stored profiles with AES-256-GCM, and
keeps the encryption key in the operating-system credential store. `add` stages the official Codex
login flow before importing the resulting credential. Close Codex before switching profiles; a
successful switch preserves local tasks and history, then requires Codex to be restarted. Use
`doctor` to inspect profile state and `recover` to finish or roll back an interrupted transition.
`switch` accepts either the profile ID or its label.

`reauth` re-authenticates the *existing* native main identity with an OpenAI device code (#3898) instead of enrolling a new profile. It is the headless-hub recovery path: no local Codex App, no `codex` binary, and no OS keyring are required. The device login must complete for the same ChatGPT account that already holds the native main slot; the credential write is fenced by the exclusive claim and a path/hash/inode snapshot, and the command output carries only the flow id, the verification URL, the device code, and status. The pool login route stays pool-only and keeps rejecting `__main__`; the equivalent dashboard surface is the Codex Auth main card's Re-login with device code control.

The v1 recovery matrix covers an OpenCodex process exiting after a transaction file has been
published by rename. It does not claim durability across an OS or kernel crash or sudden power
loss: `atomicWriteFileAsync()` does not `fsync` either the file or its parent directory.

The encrypted vault, switch journal, recovery marker, and journal quarantine live in the canonical
`<real CODEX_HOME>/.opencodex-native-main-profiles` directory, so every OpenCodex instance sharing
that Codex home observes one owner and one recovery state. Plaintext login staging remains isolated
under each `<OPENCODEX_HOME>/native-main-profile-staging` directory.

Before native-main traffic or journal recovery is admitted, the lifetime owner takes the exclusive
credential claim and removes only exact `auth.json.ocx.<pid>.<sequence>.tmp` crash residues. Each
candidate must remain a single-linked regular file under the unchanged canonical `CODEX_HOME`; it is
truncated, flushed, and then unlinked. Link/reparse substitutions, identity changes, and other
ambiguity keep native-main traffic closed, while near-miss names are never removed automatically.
This protects against cooperative OpenCodex crashes, not a malicious process already running as the
same OS user. That user and the filesystem containing `CODEX_HOME` remain trusted, and truncation
does not promise physical erasure from copy-on-write storage, snapshots, or SSD remanence.

Preview builds used `<OPENCODEX_HOME>/native-main-profiles`. That layout is never imported silently.
If `doctor` reports legacy profile state, stop every OpenCodex proxy sharing the same `CODEX_HOME`.
Then either back up and move the matching `*.vault.json`, `*.journal.json`, recovery marker, and any
referenced journal-quarantine file together into the canonical directory while preserving owner-only
permissions, or remove the old preview set and run `ocx account main register` again. Do not choose
between multiple old roots or run both layouts while any sharing proxy is active.
On Windows, preview state keyed by the former case-folded home identity must be reset rather than
moved because its encrypted AAD and operating-system keyring identity are intentionally not reused.

## Models

### `ocx models [subcommand]` · `ocx model <subcommand>`

`ocx model` is an alias of `ocx models`. With no subcommand, list saved and router-known model IDs
for configured providers, including registry seeds, custom models and this process's discovery
cache. A fresh CLI process may have an empty cache; this is not the running proxy catalog. Legacy
key presets may retain registry seeds when their configured destination changes. `--provider` filters one configured provider and `--json` returns model
metadata. `live` reads the running catalog; `add`, `edit`, `remove`, and `list-custom` manage manual
catalog entries; `enable`, `disable`, and `provider` control visibility; `selected` controls a
provider allowlist; `context` controls provider context caps; and `shadow` manages background
shadow-call interception.

The `reasoningEfforts` ladder appears only with `--json`. A `null` value means the ladder is
unknown or was not looked up, including when credential-scoped learned refusals would require
opening the OS keychain. An empty array `[]` means an explicitly empty ladder or that reasoning
effort is disabled for the model, such as by `noReasoningModels`. Use `ocx models live` to inspect
the running proxy's catalog.

Model prices are estimates in USD per million tokens. `ocx models --json` includes a
`price` object with `cost4` rates and their source; `ocx models price --json` keeps
`cost` for the saved override and reports resolved rates in `effectiveCost`.
Manual prices (including zero) take precedence, followed by the shared catalog and
verified official-price fallbacks. Unknown models return `null`; no price is invented.
Automatic defaults are derived on read and do not populate `modelCosts` in your config,
so catalog updates remain effective. Use `set-price` to save provider-specific rates.

`price --json` also preserves a saved `promptLengthPricing` policy in `cost`; the four
`effectiveCost` rates are the base rates, before evaluating a request's prompt length or tier.
Use **Models → Price** or the management API to edit a prompt-length policy. Existing `set-price`
commands replace the four base rates and keep the model's saved Flat or Custom threshold policy;
`--auto` removes both the rates and any policy.

Discover command syntax with `ocx models --help` before live work. `list-custom`
reads local configuration; `add` and `remove` save locally unless given `--live`.
Local custom writes opportunistically synchronize when a proxy exists. The remaining
model-management operations use the running proxy. Check readiness and version
before live calls; offline inspection does not require starting a proxy.
Display-name overrides for discovered models have their own command, separate
from custom-model `edit`.

| Subcommand | Supported flags | Action |
| --- | --- | --- |
| `list` (default) | `--provider <name>`, `--json` | List local saved and router-known models, with estimated input/output prices. |
| `live` | `--provider <name>`, `--json` | Read the running catalog, including models discovered at runtime. Rows are flagged `native`/`routed`, `custom`, and `enabled`/`disabled`. |
| `price <provider/model>` | `--json` | Read the saved manual override and effective price, including automatic catalog defaults. |
| `set-price <provider/model>` | `--input <rate>`, `--output <rate>`, `--cache-read <rate>`, `--cache-write <rate>`, `--auto`, `--json` | Set display prices in USD per 1M tokens. Input/output are required when setting; omitted cache rates become zero. `--auto` removes only this model's override. |
| `add <provider> <modelId>` | `--display-name <name>`, `--context-window <tokens>`, `--modalities <text,image,audio>`, `--reasoning-efforts <levels>`, `--default-reasoning-effort <level>`, `--live`, `--json` | Register a custom model locally or, with `--live`, on the running proxy. |
| `edit <custom-id>` | `--model-id <id>`, `--display-name <name\|->`, `--context-window <tokens\|0>`, `--modalities <text,image,audio\|->`, `--json` | Edit a custom model. `-` clears a field; `0` clears the context window. |
| `remove <custom-id\|provider/modelId>` | `--yes`, `--live`, `--json` | Delete a custom model locally or on the live target. Live removal and local JSON removal require `--yes`; local text mode retains interactive confirmation. |
| `display-name <provider/raw-model-id>` | `--set <text>` or `--clear`, `--json` | Set or clear the discovered model's display override; preserve the raw upstream ID. |
| `order status` | `--json` | Read saved order/mode, routed candidates and known featured state. |
| `order set` | `--models <CSV>` or `--mode <default\|alphabetical\|provider\|most-used>`, `--json` | Set a complete routed permutation or derive a preset order. |
| `order reset` | `--json` | Clear saved order and mode, retaining featured selection. |
| `list-custom` | `--json` | Show all custom models with the `custom-id` the other subcommands take. |
| `enable <provider/model\|native-model>` | `--native`, `--json` | Make one model visible to Codex. |
| `disable <provider/model\|native-model>` | `--native`, `--json` | Hide one model from Codex. |
| `provider <name> <on\|off>` | `--json` | Enable or disable every model of one provider in a single write. |
| `selected <provider>` | `--set <id,id...>`, `--clear`, `--json` | Read or replace the provider model allowlist. `--clear` removes the allowlist so every model is offered. |
| `preset show` | `--provider <name>`, `--json` | Read shipped preset versions and the applied mode, optionally for one provider. |
| `preset apply <provider>` | `--all`, `--json` | Apply the curated preset; `--all` clears the allowlist. A zero-match preset leaves selection unchanged and reports `fallback: "preset-empty"`. |
| `new-policy [on\|off\|admit]` | `--provider <name>`, `--json` | Read or change exposure policy for newly discovered models; omission of provider selects global policy. `admit` appends arrivals to a custom `selectedModels`. A provider read can report `inherit`. |
| `new-arrivals` | `--json` | Read recorded recent discoveries by provider; does not force a new upstream discovery. |
| `acknowledge <provider/model>...` | `--provider <name>` instead of models, `--json` | Remove models from the recent discoveries without enabling or hiding them. Name models from one provider as `new-arrivals` prints them, or use `--provider` for all of that provider's. An unlisted model or unknown provider exits 4 and changes nothing. If the Codex catalog refresh fails, is pending or is degraded, the discoveries are still cleared, but the command exits 1 and tells you to run `ocx sync`. A skipped refresh that cannot be retried, such as on a machine without a Codex catalog, still exits 0. |
| `context <status\|value <tokens> [--set-all]\|provider <name> on [--value <tokens>]\|provider <name> off\|all <on\|off>>` | `--json` | Read or set the context-window cap, globally or per provider. `value <tokens> --set-all` also re-points every routed provider (like the dashboard toggle); without it the value only becomes the default. `provider ... on --value <tokens>` sets an explicit cap for that provider only (`--value` is valid with `on` only). |
| `shadow <status\|set> [model\|-]` | `--enabled <on\|off>`, `--json` | Read or set the replacement model for Codex's background helper calls. `-` clears the model. `status` also reports `sourceModels`, the helper slugs the proxy intercepts (default: `gpt-6-luna`, `gpt-5.6-luna`; clients through 0.144.x used `gpt-5.4-mini`, which an explicit `sourceModels` override can restore). |

```bash
ocx models live --json                                  # what Codex can actually see right now
ocx models disable anthropic/claude-haiku-4             # hide one routed model
ocx models enable gpt-5.6-sol                           # no slash, so it is treated as native
ocx models provider zenmux off                          # hide a noisy provider wholesale
ocx models selected anthropic --set claude-opus-5,claude-fable-5
ocx models selected anthropic --clear                   # drop the allowlist again
ocx models add deepseek deepseek-v4 --display-name 'DeepSeek V4' --context-window 128000 --modalities text,image
ocx models list-custom --json                           # read the custom-id for edit/remove
ocx models remove deepseek/deepseek-v4 --yes
```

A model selector with a slash is routed (`anthropic/claude-opus-5`); a bare id is treated as a
native OpenAI model, so `--native` is only needed to force that reading for an id that would
otherwise look routed.

`--modalities` accepts only `text`, `image`, and `audio`. Codex parses that field as a closed enum
and rejects an entire catalog containing any other value, so `add`, `edit`, and the management API
all refuse the bad value rather than storing something the catalog writer would have to strip later
(#759).

For `models add`, `--reasoning-efforts=` explicitly declares an empty reasoning-effort list,
both locally and with `--live`. The `ocx models list-custom` table shows `[]` for an explicit
empty list and `-` when the model inherits its reasoning efforts.

### Live custom models and local save outcomes

Use configured provider names and raw upstream model IDs. For an authorized
live addition or deletion, inspect the intended target and read back afterward:

```bash
ocx ready --json
ocx status --json
ocx models add <provider> <raw-model-id> --live --display-name 'Research model' --context-window 128000 --modalities text --json
ocx models live --json
```

Keep the returned stored `id`. Removal uses `ocx models remove <complete-stored-id> --live --yes --json`
or an unambiguous provider/model selector from that target. Display labels and ID
prefixes are not selectors. There is no local fallback, revision-protected deletion
or alternate-ID retry. `models list-custom --json` is a local list, not a live
registry read for another target.

Without `--live`, add/remove JSON returns `{action, model, needsSync, sync}`.
No proxy means `sync: {"status":"not-attempted","ok":false}`, `needsSync: true`
and exit 0: the local save succeeded and opportunistic sync was not attempted.
Attempted sync failures/refusals are nonzero while preserving the save. Only
complete applied sync clears `needsSync`; policy-skipped success may exit 0 with
it still true. JSON removal requires `--yes` even on an interactive terminal.

### Display names and picker identities

```bash
ocx models display-name <provider>/<raw-model-id> --set 'Research model' --json
ocx models live --json
```

This command splits on the first slash and retains every remaining slash in the
raw upstream model ID. Do not substitute an encoded public picker ID or alias.
`--clear` is the alternative to `--set` and sends null. Label overrides do not
change pricing or public identity. A recognized saved-but-failed-refresh result
has `saved: true` and exit 1; inspect state before another write.

```bash
ocx models order status --json
ocx models live --json
ocx models order set --models '<complete-public-id-permutation>' --json
ocx models order status --json
```

Manual ordering uses the public IDs in `pickerAvailable`, every routed candidate
exactly once, with current featured models in their exact required leading order.
Blank, duplicate, missing, unknown and ambiguous entries refuse. The CLI re-reads
settings and model identities immediately before the manual PUT; changed state
returns conflict. This is an observational check, not CAS, so read back afterward.
It never silently drops native identities or modifies featured selection.

Alternatively select `--mode alphabetical`, `--mode provider`, or `--mode most-used`.
These presets do not prepend the manual featured prefix. Most-used reads all-time,
all-surface usage, retains unranked candidates, and refuses incomplete history.
Both manual and non-default modes refuse saved orders containing bare native IDs.
If clearing that saved order is intended, use `ocx models order reset --json` or
`ocx models order set --mode default --json` first. Do not auto-reset on refusal.

Live custom and order writes include `catalogRefresh`. Only committed,
nondegraded refresh exits 0; skipped, failed or degraded refresh returns the saved
receipt with exit 1. Order receipt `applied` is the featured roster, not client
convergence. Unknown outcomes require inspection, not an assumption of rollback.

### Apply a preset and verify selection

```bash
ocx models preset show --provider anthropic --json
ocx models preset apply anthropic --json
ocx models selected anthropic --json
ocx models new-policy --provider anthropic --json
ocx models new-policy off --provider anthropic --json
ocx models new-policy --provider anthropic --json
ocx models new-arrivals --json
```

The writes require intent to change selection or discovery policy. Read back the
selection and policy; a saved preset fallback can leave the previous selection
intact. `preset apply <provider> --all` is the supported all-models mode; the
dashboard's disabled custom preset does not add another selectable mode.

### Mark one model text-only

Use `ocx provider add mine --adapter openai-chat --base-url https://example.com/v1 --default-model model-a --text-only` when registering a provider, or `ocx provider edit mine --model model-a --text-only` for an existing provider. Add can use `--model` or its default model; edit requires `--model`. The flag updates only that exact model's `modelCapabilities.inputModalities` to `["text"]`, preserving other models and axes.

### Cached quota history

Automatic OpenAI account exhaustion checks distinguish purchased usage credits from reset
tickets. Spending remains off by default: enable **Use credits** for that account (stored in
`creditCodexAccountIds`). Only that opt-in together with a fresh positive spendable balance or
unlimited credits can keep an account eligible after included usage reaches 100%; an upstream refusal or overage limit still
blocks that evidence. Credit evidence expires after five minutes, and usage headers do not
renew its clock. `pause-exhausted` uses this rule. Reset tickets alone never grant automatic
headroom, and a credits-only response cannot clear a request cooldown. For the main account, enabled spendable credits after limit bypass the local hard lock.

`ocx account history openai <pool-account-id> [--limit 1-200] [--json]` reads stored observations without contacting the provider. The output separates actual observation time, WHAM or response-header source, window family and usage percentage. At most 200 observations per account are retained for 30 days, with global storage bounds.

`ocx account history openai --pool-windows [--json]` reads a read-only pool-wide diagnostic backed by `GET /api/codex-auth/quota/pool-windows`. It includes only selectable accounts with a fresh (at most 30 minutes old) current-credential shared five-hour window whose duration is exactly 18,000 seconds and whose weekly headroom is known. Stale, missing, weekly-blocked, weekly-unverified, unsupported or ambiguous, and excluded rows are reported separately. For comparable accounts it shows the implied window start (reset minus five hours) and cyclic phase gaps, then a separately labelled hypothetical target gap of `300 / N` minutes for at least two accounts. The diagnostic treats provider activation semantics as unverified, does not propose an activation time, and never refreshes, warms up, schedules, starts or spends quota. A change to account membership or credential generation during the read fails safely so evidence from different generations is never combined.

When the same pool account keeps reporting two different seven-day windows (for example 100% used
with a reset in a few hours, then 24% used with a reset next week), the account row carries
`weeklyQuotaConflicts` with each window's usage, reset, source and last observation time. The
QUOTA column of `ocx account list openai --quota` adds `(weekly windows conflict)`, and the
dashboard card explains that the reset it shows may not restore the full allowance. OpenCodex does
not pick either window and does not change account selection, hard locks or credit use because of
it. The warning clears once the earlier reset time has passed.

Ordinary token refresh preserves history. Reauthentication, removal or account replacement retires the old publication. Native main and probes performed before a login is published are not included. Missing history means insufficient observations, not zero usage. This command does not spend quota. Effective estimates, when supported by observations, carry the limitations below.

The history output also includes effective reported-token estimates when same-window observations and attributable usage support them. Each estimate includes a sample count and low confidence. Quota rounding, external usage and assumed log-label continuity limit the inference; it is not your provider’s token allowance. Missing or truncated ledger evidence returns insufficient evidence. `--limit` controls displayed history, not the bounded estimate input.

### `ocx account routes anthropic`

Read the saved Anthropic OAuth model routes, replace them from a local JSON array, or clear them:

```sh
ocx account routes anthropic --json
ocx account routes anthropic --file routes.json
ocx account routes anthropic --clear
```

The file is limited to 64 KiB and may start with a UTF-8 BOM. The server validates each route and stores it under `anthropicAccountPool.routes`; writes require the running proxy. Use stored account IDs from `ocx account list anthropic --json`. Rules only affect the enabled pool and never claim that an account is entitled to a model. Request logs identify a matched rule as `route:#<n>` (1-based list position), without its operator name.

Vision and web-search helpers match their own model independently and can fail locally when their
strict route has no eligible account. See [Anthropic helper account routing](/reference/configuration/providers/#anthropicaccountpool-experimental).
