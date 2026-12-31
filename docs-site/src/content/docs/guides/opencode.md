---
title: opencode
description: Use any routed model from opencode — opencodex injects a runtime provider block and leaves your own opencode config untouched.
---

opencode reads its providers from merged JSON config layers rather than environment
variables, so there is no `ANTHROPIC_BASE_URL`-style slot to inject. `ocx opencode`
bridges that gap: it ensures the proxy is running, builds a provider block from the
visible catalog, and injects it through OpenCode's inline runtime layer
(`OPENCODE_CONFIG_CONTENT`).

## Quickstart

```bash
ocx opencode
```

This ensures the proxy is running and launches opencode with the generated
`provider.opencodex` and `providers.opencodex` blocks injected for that process — the
legacy spelling opencode V1 reads, and the native V2 spelling. Both carry reasoning-effort
variants in the format their client reads. Extra arguments pass through:
`ocx opencode run "hello"`.

Routed models appear in the picker under the `opencodex` provider:

```text
opencodex/kiro/glm-5
opencodex/gpt-5.6-sol      # native slugs stay unprefixed
```

Bare native OpenAI `gpt-*` rows appear only while the canonical `openai` provider is enabled and not
in Codex Direct mode; usable account-qualified `<namespace>/gpt-*` rows stay in the export while
Codex Direct mode is on. Direct mode forwards each caller's own OpenAI credential while opencode
sends the proxy's key, and a disabled `openai` provider makes the proxy refuse every bare `gpt-*`
selector; in both states the launcher, the managed integration and `ocx export` leave bare `gpt-*`
rows out rather than offering a model that cannot run.

## Protocol per model

Both blocks send requests to `/v1/responses` by default: V1 through `@ai-sdk/openai`, V2 through
`@opencode/ai/providers/openai-compatible-responses`. A model routed directly to a Chat Completions
provider that uses key or local auth gets a per-model override back to `/v1/chat/completions`
(`provider.npm` in V1, `package` in V2), so its turns keep that provider's own wire. Native
OpenAI models, combos, routing policies and models whose route cannot be resolved use Responses.
Refresh a managed integration or re-export a manual snapshot to pick up a protocol change.

## Reasoning effort

opencode exposes reasoning effort as model *variants*. opencodex writes one variant per
declared effort, including `none` when the model explicitly supports disabling reasoning.
The selection reaches the proxy as a reasoning effort, not just a picker label. Existing
upstream effort pins in opencodex still apply.

Two provider blocks are generated for this:

| Block | Read by | Carries variants |
|---|---|---|
| `provider.opencodex` | opencode V1 (`npm` + `options`) | legacy options map |
| `providers.opencodex` | opencode V2 (`package` + `settings`) | native settings array |

V2 uses its native variant array rather than the legacy map. The blocks name the same provider
and model IDs and merge into one provider entry. No model appears twice. V2 always writes a
variant array, empty when no choices are declared, to suppress automatic low/medium/high
choices. Known fixed-depth reasoners in the legacy block disable every automatically generated
rung for the same reason; those disabled entries are not selectable efforts.

A known model default is exported; selecting a variant overrides that client default.
No default is invented when the catalog declares none. The launcher regenerates these
settings each time; refresh a managed integration or re-export a manual snapshot after
changing the default in opencodex.

## Images and attachments

opencode decides whether a model takes an image from the model entry itself, and it cannot ask
models.dev about `opencodex` — this provider is not there. The generated blocks therefore
carry per-model capability fields taken from the effective metadata the proxy reports at
`GET /api/models`. For example, the legacy block carries `attachment` and `modalities`:

```json
"gpt-5.6-luna": {
  "name": "gpt-5.6-luna (native)",
  "limit": { "context": 272000, "output": 128000 },
  "attachment": true,
  "modalities": { "input": ["text", "image"], "output": ["text"] }
}
```

V2 receives native `capabilities.input` and `capabilities.output` fields; known tool support
uses `capabilities.tools`. Legacy clients read the fields in the example above. When
the catalog reports image input for a model the vision sidecar covers, opencode lets the
attachment through so the sidecar can describe it before the upstream call.

V2 requires a `tools` boolean whenever the native capabilities object exists. When tool support
is unknown, that object is omitted; known input modalities still reach V2 through the legacy
block's migration. This avoids inventing tool support or invalidating the provider's native settings.

Unknown capabilities leave OpenCode's own fallback assumptions in place; they are not detected
provider facts. Explicit text-only metadata prevents image requests on the client side.

Custom models inherit known catalog metadata unless an explicit override is stored. A custom
entry declaring text only stays text-only. Unknown capabilities are omitted rather than
invented; an explicit empty reasoning ladder does not declare the model incapable of reasoning.

## Your own config is never modified

The launcher does not copy or rewrite `~/.config/opencode/opencode.json`,
project `opencode.json` / `opencode.jsonc`, or any other on-disk config layer. It may
read global or project config to detect a provider override — under `provider.opencodex`
or `providers.opencodex` — while your existing providers, agents, keybinds, MCP entries,
and relative `{file:…}` references keep resolving from their original files.

The JSONC reader accepts a single leading UTF-8 byte-order mark (BOM), as emitted by some Windows editors. BOM characters inside strings remain unchanged.

For this launch only, opencodex adds both generated blocks — `provider.opencodex` and
`providers.opencodex` — through OpenCode's inline runtime layer. That layer merges after global/custom/project config
and overrides only conflicting keys for the child process.

| Layer | Behavior with `ocx opencode` |
| --- | --- |
| Global / custom / project config | Left on disk exactly as you wrote it |
| Inline runtime (`OPENCODE_CONFIG_CONTENT`) | Receives the generated `provider.opencodex` and `providers.opencodex` blocks (merged into any inherited inline config) |
| Relative `{file:…}` paths | Still resolve against the config file that originally defined them |

If a global or project config also defines the provider under `provider.opencodex` or
`providers.opencodex`, the launcher prints an informational note with the "wired" line: the runtime
layer from `ocx opencode` overrides it for that launch.

### When an opencode background service is running

An opencode v2 client normally attaches to a background service that is already running. That
service loaded its config when it started, so it never sees the runtime layer. Before launching,
`ocx opencode` asks `opencode service status`. If a service is running and you started an
interactive session, `run`, `mini`, `debug config` or `debug agents`, the launcher adds
`--standalone` (a private server that reads the runtime layer) and prints one line saying so.
A launch that already passes `--standalone` is left as you wrote it. For any other command,
or a launch with `--server`, the launcher keeps your arguments and, only while a service is
running, prints a warning in place of the "wired" line, because that service will not load the
provider.
Use `ocx export --client opencode` for a block the service reads. If the status check fails or
times out (opencode v1 has no service), the launch is unchanged.

## Putting the block into your own config

`ocx opencode` injects the provider block for one launch only, which means plain `opencode` still
knows nothing about the proxy. When you want routed models available from plain `opencode` — or
from an editor extension that never goes through the launcher — `ocx export` prints the same
provider block for you to merge into your own config:

```bash
ocx export --client opencode
```

The proxy must be running. The command prints the config, the canonical destination
(`~/.config/opencode/opencode.json`, or under `XDG_CONFIG_HOME` when that is set), the merge
warning, and the env export line. It never touches that file — the section above stays true, and
moving the block into your config is your explicit act.

:::caution[Merge, never replace]
Merge both blocks — `provider.opencodex` and `providers.opencodex` — into your existing config.
Replacing the whole file with the exported one destroys your other providers, agents, keybinds,
and MCP entries. `ocx export --out` refuses to overwrite an existing file for exactly this reason,
so point `--out` at a scratch path and copy the blocks across:

```bash
ocx export --client opencode --out ~/opencodex-opencode.json
```
:::

Unlike the launcher's runtime block, a merged block is a static snapshot: it does not follow your
catalog. Re-run `ocx export` after you add a provider or change model visibility or metadata.
Alternatively, [enable the managed integration](/guides/integrations/): `ocx sync` safely
refreshes its already-owned blocks, leaving hand-edited or removed blocks untouched.

Once merged, export the admission key before launching opencode. A listener bound only to loopback
does not check it, but OpenCode still refuses an unset key, so any nonempty value works there:

```bash
export OPENCODEX_OPENCODE_API_KEY=<your key>
```

## The admission key is not written to disk

When the proxy requires an API key, the inline runtime config carries opencode's
`{env:…}` reference rather than the secret. Loopback binds use that reference as
`apiKey`; non-loopback binds send it only through `x-opencodex-api-key` so proxy
admission stays separate from any upstream `Authorization` header.

Loopback example:

```json
"options": {
  "baseURL": "http://127.0.0.1:10100/v1",
  "apiKey": "{env:OPENCODEX_OPENCODE_API_KEY}"
}
```

Non-loopback example:

This is a manually configured remote-client example. Configure a TLS frontend first, then use its HTTPS URL; OpenCodex does not terminate TLS or discover that URL for `ocx opencode`. Plain LAN HTTP exposes the admission credential in transit. Alternatively, keep the proxy on loopback and use a local SSH tunnel. See [TLS for the data listener](/guides/remote-hub/#giving-the-data-listener-tls).

```json
"options": {
  "baseURL": "https://proxy.example.com/v1",
  "headers": {
    "x-opencodex-api-key": "{env:OPENCODEX_OPENCODE_API_KEY}"
  }
}
```

The real value is passed only through the child process environment.
`OPENCODEX_API_AUTH_TOKEN` takes precedence, then the hardened service token file, then
a configured API key — which is what a non-loopback bind requires.

A listener bound to loopback (`127.0.0.1`, the default) does not require a data-plane key, even
when client API keys are configured. OpenCode itself still needs a nonempty `apiKey`: it refuses an
unset `{env:…}` reference with `Missing auth credential: apiKey` before sending the request. When the
[managed integration](/guides/integrations/) or the dashboard's client config targets the
[unauthenticated loopback listener](/reference/configuration/server/), it writes the non-secret
`opencodex-loopback` placeholder as `apiKey`, so nothing has to be exported. Other paths, including
`ocx export` and a loopback bind without that listener, keep the reference, so export
`OPENCODEX_OPENCODE_API_KEY` for them: the admission key where one is required, or any nonempty
value on a loopback bind, which does not check it. A loopback URL alone does not establish that no
key is checked: a public listener bound to `0.0.0.0` still requires an accepted key when reached
through `127.0.0.1`, and so does an authenticated listener reached through an SSH forward. Export the key whenever the destination checks it, for example when `hostname` is set beyond
loopback and the client does not target the unauthenticated loopback listener; see [Remote access](/reference/configuration/server/#remote-access). This admission key is opencodex's
own, and is unrelated to the upstream provider keys configured under
[Providers](/guides/providers/).

## Reverting

Nothing to undo — no generated config file is written under `~/.opencodex`. Run plain
`opencode` and it reads your own config exactly as before.

## Model limits

`limit.context` is written only when the catalog reports an authoritative context window; when it
does not, the whole `limit` block is omitted and opencode keeps its own defaults.

Output limits use the model’s known maximum from catalog or generated metadata. For an unknown limit, first cap the provider’s `defaultMaxOutputTokens` at half the context window (rounded down), then take the larger of that value and `32000`. The output limit is always clamped to the context window, including known limits below `32000`.

Known input limits are also carried and clamped to context; unknown input limits are omitted.
CLI export, dashboard export, managed refresh and the launcher share the effective metadata.

The `opencodex` provider block is regenerated on every launch, so per-model tweaks made inside it
will not survive. Keep custom entries under a provider key of your own instead.

## Slow local models (prefill timeouts)

opencode waits a bounded time for the first response header from a provider (five minutes by
default in current V2), and a separate, longer bound between streamed chunks. Behind the
`opencodex` provider, a local model (LM Studio, vLLM,
Ollama, or any self-hosted endpoint) can spend longer than that in prompt *prefill* on a large
prompt — processing the prompt before it emits a single token. On a non-streaming turn the proxy
sends opencode nothing until the upstream completes, so opencode's own header wait fires first and
the turn fails with `Timed out waiting for response headers`, even though the model is still
working.

Because the generated `opencodex` provider multiplexes every routed upstream under one block and
opencode's timeouts are provider-wide, raise or disable the wait for the whole provider with
`opencodeClientExport` in your opencodex config. It is omitted by default, so opencode keeps its
native waits (header and the longer chunk bound) unless you opt in:

```json
{
  "opencodeClientExport": {
    "headerTimeoutMs": false,
    "chunkTimeoutMs": 1800000
  }
}
```

| Field | opencode setting | Meaning |
| --- | --- | --- |
| `headerTimeoutMs` | `settings.headerTimeout` | Wait for the proxy's first response header. A number of milliseconds, or `false` to disable. |
| `chunkTimeoutMs` | `settings.chunkTimeout` | Wait between streamed response chunks. A number of milliseconds, or `false` to disable. |
| `timeoutMs` | `settings.timeout` | Whole-request bound. A number of milliseconds, or `false`. opencode applies no default. |

Each value is emitted verbatim into both the `provider.opencodex` (`options`) and
`providers.opencodex` (`settings`) blocks. Disabling `headerTimeout` removes opencode's safety net
against a genuinely hung proxy for every model routed through it, so prefer a large explicit value
(for example `1800000` for thirty minutes) unless you specifically want no bound. A malformed value
is dropped and opencode keeps its native default rather than failing to load.

## Interrupted GPT streams

An `upstream_reset` error containing `codex websocket stopped answering after the response started`
comes from the upstream ChatGPT WebSocket. A peer that previously answered a ping stopped
sending both response frames and pongs. Response frames count as activity even if later pongs
are missing, so a response that continues streaming is not supposed to hit this watchdog.

This is separate from OpenCode's header and chunk timeouts above. Increasing those settings
does not change OCX's upstream liveness check.

OCX ends the failed stream and lets the client decide whether to retry. It does not silently
resend a request inside an already-started response. Native OpenCode 2.4.3 has been verified
to retry this failure through the Responses provider: it sends the same main input in a new
attempt, with the partial text belonging to the interrupted assistant message. A completed
tool result stays in the client history when a later response is retried.

If this happens repeatedly, inspect the network path between OCX and ChatGPT. You can also
select HTTP/SSE for the canonical `openai` provider. Merge this field into the existing `openai`
provider in `~/.opencodex/config.json` (or `$OPENCODEX_HOME/config.json` when `OPENCODEX_HOME` is set; this is OCX's configuration, not OpenCode's) and restart the proxy:

```json
{
  "providers": {
    "openai": {
      "upstreamWebsocket": false
    }
  }
}
```

This changes the upstream transport without changing the account or endpoint. Native mid-turn
steering and injection require the upstream WebSocket and are unavailable with this setting.
The client-facing `websockets` setting is separate. See
[provider configuration](/reference/configuration/providers/).

When reporting a stream failure, include the OCX and OpenCode versions, the model and transport,
and the diagnostic fields `cause`, `frames`, `relayed`, `elapsed`, `pings` and `pongs`.
Frame totals do not show when the last frame arrived; they cannot establish that data was still
flowing when the connection failed.

### Reproduce with the native client

From a source checkout with dependencies installed (`bun install`) and the Bun CLI available, the opt-in regression harness runs an installed OpenCode binary against an actual OCX listener
and a controllable local WebSocket server. It covers interrupted text, incomplete tool arguments,
a completed harmless tool followed by a failed response, cancellation, and active streaming with
missing pongs. The upstream model is a deterministic fixture; no real account is used.

```bash
OCX_TEST_OPENCODE_BIN=/absolute/path/to/opencode \
  bun test tests/clients/opencode-interrupted-stream.test.ts
```

Set `OCX_TEST_STREAM_AUDIT` to a directory to retain the native output, request hashes and timing.
The watchdog cases use real timers, so allow several minutes for the full opt-in run.

## Requirements

opencode must be installed and on `PATH`:

```bash
npm install -g opencode-ai
```

The launcher reads the model catalog with the local admin token from the environment or the running proxy home. It connects directly to a loopback management listener and refuses redirects. A hub bound only to a nonlocal address needs its loopback `hub.managementIngress` enabled. The admin token is not passed into the OpenCode child; inference continues using its separate data key. If the local admin token is missing, the launcher reports the problem rather than retrying with a data key.
