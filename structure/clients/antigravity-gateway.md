# Antigravity Gateway Connect

OpenCodex points Google's official Antigravity clients at its own gateway so a user can run the desktop
app or the `agy` CLI through any provider OpenCodex routes. It is for a person on the machine that runs
the proxy. It does not use the client-integration store described in [integrations](integrations.md):
these clients are configured through Google's gateway settings, not through a provider catalog file.

## The two clients

| Id | What it is | Where the gateway setting lives |
| --- | --- | --- |
| `antigravity` | The desktop app (2.15 and newer) | the `gateway` block and `models.defaultModelId` in `~/.gemini/config/config.json` for 2.30+ and `~/.antigravity/settings.json` for 2.15–2.29 |
| `agy` | The command-line client (1.2.15 and newer) | a marked shell function in the bash, zsh and PowerShell profiles, exporting `AGY_LLM_GATEWAY_*` for `agy` only |

Each desktop version reads only its own settings file, and app upgrades leave gateway configuration
at its existing path. The connector in `src/integrations/gateway-clients/antigravity.ts` writes both
paths for fresh installs, upgrades and downgrades without detecting the app version.

The `agy` connector edits shell profiles. On Windows it uses existing PowerShell 7 and Windows
PowerShell profiles, or creates the PowerShell 7 profile if neither exists. It also uses an existing
`.bashrc`. On macOS and Linux it uses existing bash, zsh and PowerShell profiles and creates the
active bash or zsh profile if needed. Google lists `agy` for macOS and Linux only, so the Windows
path is reported as untested.

## Target and the secret rule

`resolveGatewayTarget` in `src/integrations/gateway-clients/index.ts` asks `localInferenceDestination` for
the URL a local client dials and writes the fixed placeholder key `opencodex-local`. When that destination
requires a data-plane credential, the connect is refused with `requires-admission-token` before any file is
touched: OpenCodex never writes a real secret into a client file. `ocx connect antigravity --model` and
the Antigravity connect route accept a model selector of one line and at most 200 characters. The agy
connect command refuses `--model` with exit 2, and the agy connect route refuses a `model` field with
HTTP 400 `invalid-body`.

## Stash and restore

Connect keeps the original bytes (or records that the file was absent), directories it created,
and the applied or pending SHA-256 in `<config dir>/gateway-clients/<id>.json`. That record uses
owner-only permissions, including a protected ACL on Windows. Client files use ordinary atomic
replacement with inherited ACLs on Windows and retain their existing mode on POSIX.

The Antigravity stash uses `version` 1 with a `files` array of per-file records. The connector also
accepts the older flat version-1 record for `~/.antigravity/settings.json`. Reconnect adds the modern file's record while
preserving the original legacy restore data. Connect preflights both settings files before writing
either one. Disconnect preflights and restores only recorded files, restoring each independently
and retiring each completed record. Partial write or restore failures keep the recovery data needed
for a retry.

The named restore destination must match one of the two Antigravity settings paths or a fixed agy
profile candidate under the user's home. Connectors explicitly resolve client symlinks and read
regular files up to 4 MiB. Each Antigravity settings file must resolve to its own exact path under
the canonical home, and its parent must resolve to the corresponding `.gemini/config` or
`.antigravity` directory. An agy file must resolve to a fixed profile path for the same shell family
under the canonical home, and its parent must resolve to its expected directory.
Multiple agy profiles resolving to one file are updated once. The check runs before staging and again
before replacement or removal. New restore records also pin the resolved destination. If the file or its
resolved destination changes before replacement, the write is refused. Connect and disconnect use the
config-mutation lock, with the client lifecycle lock outside it on the CLI and management paths.

Disconnect reports one of three outcomes.

- **exact.** The file still equals what OpenCodex wrote, so the original bytes are written back, or the file
  and the directories OpenCodex created are removed when it did not exist.
- **path-wise.** The user edited the file since. Only OpenCodex's own entries are reverted: `gateway`,
  `models.defaultModelId` and `models.list` in the app settings, the marked block in a profile. Every edit
  outside those is kept. Antigravity compares JSON values structurally and refuses the restore if a
  managed entry differs from both its applied and prior values. An agy block is removed between its
  two standalone marker lines, including edits inside the block.
- **none.** There is no record, or the file is already gone; nothing is changed.

Reconnect keeps the first record while the client is connected. If the file was edited in between,
disconnect restores path-wise. Edits to fields that reconnect leaves alone survive. For example, if
only the gateway URL changed and the placeholder key stayed in place, reconnect sets the OpenCodex
URL again and disconnect restores the original gateway block.

Connect journals the replacement hash before editing the client file, so disconnect can recognise
the original and pending states after an interrupted write. A profile is read as UTF-8 without NUL
bytes or as BOM-prefixed UTF-16LE (used by Windows PowerShell 5.1 redirection). It is written back
in the same encoding. Connect refuses incomplete or ambiguous agy markers before staging any profile
updates. During disconnect, an untracked profile that cannot be resolved or read is skipped.
If a recorded profile cannot be decoded, disconnect refuses with `unsupported-file` and keeps the
recovery record. Incomplete or ambiguous markers in a recorded profile yield
`agy-profile-restore-required`. When both markers are absent, connect and disconnect require its
bytes to match the saved original or a journaled path-wise restore, or return the same refusal.
The refusal names the home-relative profile and asks the user to restore the complete marked block
or the saved original profile before retrying. The CLI and uninstall surface the same repair message.
Disconnect records the expected hash before a path-wise write so a retry can verify profiles whose
restore already finished.
Antigravity uses the same refusal for a managed settings conflict or a settings file it cannot parse,
including one that is not UTF-8.

`src/cli/uninstall-client-state.ts` disconnects every gateway client with a restore record before
removing config. The production dependency set supplies the current user and config directory.
Callers that inject teardown dependencies must supply a gateway context or teardown refuses before
cleanup starts. Uninstall holds the lifecycle lock through both steps and aborts removal on any
refusal, leaving the failed client's record available for a retry. Retiring the last record removes
the restore directory when empty. Uninstall also clears an empty directory left by an earlier restore
and preserves unknown entries inside it.

## Which setting wins

Status lists `~/.gemini/config/config.json` first and `~/.antigravity/settings.json` second. It reports
`connected` only when both files match the OpenCodex gateway. Incomplete wiring is `drifted`.

Antigravity resolves the gateway as `admin_settings.json` over `AGY_LLM_GATEWAY_*` variables over the user
settings file. Status reports an organisation `admin_settings.json` that sets `gateway` and an
`AGY_LLM_GATEWAY_URL` in the OpenCodex process environment as `overrides` without echoing a
credential. An override set only in the Antigravity process is invisible to OpenCodex.

## Surfaces

Route → Clients includes a separate read-only Gateway clients section. It links both clients to
Route → Antigravity, and reads the gateway status route (no file writes, bulk disable or install
counts). Missing, malformed or failed status is unknown, and so are an unreadable `admin_settings.json` and a
disconnected client whose settings file cannot be parsed unless a confirmed override applies. A confirmed override takes priority over an unknown or connection badge.
The exception is `env-gateway` on a connected agy: its shell function sets those variables itself.
The badges describe configuration, not whether the app is installed or running. They use the
Route card state styling, while the text distinguishes an override from ordinary drift.

`src/server/management/gateway-client-routes.ts` serves `GET /api/gateway-clients` and
`POST /api/gateway-clients/{id}/connect|disconnect`; `handleIntegrationRoutes` in
`src/server/management/integration-routes.ts` loads it on demand for that prefix, so
`src/server/management-api.ts` does not name it. Every note and override in a status carries a stable
`code` beside its English `text` or `detail` (`GATEWAY_NOTE_TEXT` in `types.ts` is the one English
source); the CLI prints the English, the dashboard tab translates the code, and an action's outcome is
rendered from `code`, `changed` and `restore`. A refusal is HTTP 409 with `{ok, code, message}`. The
agy profile repair refusal also includes a display-only `profilePath` for the translated guidance.
An unknown id is 404. The routes sit behind the ordinary management auth and origin checks, and a sibling
instance refuses the mutations. `ocx connect|disconnect antigravity|agy` and
`ocx connect antigravity|agy status` in `src/cli/gateway-client-command.ts` call those routes through the
running proxy and run the same connectors in-process when the proxy is not running. The dispatch branch sits
before the hub `connect` logic and the disconnect restart flow, which are about a remote hub and do not apply.

The Gemini-compatible gateway surface uses the [Gemini inbound dispatcher](../data-planes/gemini-inbound.md).
The optional [Antigravity OAuth native leg](../data-planes/gemini-native.md) is configured in
OpenCodex and selected for an eligible route after admission.
