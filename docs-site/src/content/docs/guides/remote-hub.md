---
title: Remote Hub Deployment
description: Run a one-port opencodex hub on Linux, macOS, or Docker with a loopback companion listener, a self-provisioned data token, ocx hub invite, a loopback-only management ingress, Tailscale Serve, and headless OAuth.
---

For SSH machine links, see [Remote Link](/guides/remote-link/).

An opencodex hub keeps provider credentials and usage state on one host while authenticated clients
use its data plane remotely. The browser-facing management plane is separate: an optional listener
binds only `127.0.0.1`, serves the dashboard and `/api/*`, and is intended to sit behind Tailscale
Serve or another operator-owned HTTPS frontend.

The data plane is **one port**. Remote machines dial `hostname:port` with their own per-client key;
the hub's own processes dial `127.0.0.1:<the same port>` with no credential, through the loopback
companion listener. Start from [the recipe below](#linux-systemd-or-macos-launchd), then hand a
second machine a ready-made command with [`ocx hub invite`](#inviting-another-machine).

The management ingress never serves `/v1/*`, `/healthz`, or `/readyz`. When explicitly enabled,
Remote Workspace admits only its paired bearer-authenticated agent WebSocket and one-time pairing
exchange; see [Remote Workspace](/guides/remote-workspace/). Do not publish its
port directly, do not add a cloud-firewall rule for it, and do not use Tailscale Funnel. Funnel is a
public-internet surface and is outside this deployment model.

With management ingress enabled, the local dashboard command opens `http://127.0.0.1:<management port>` so the address matches the IPv4-only listener without resolving `localhost`.

Client configurations exported or applied through that dashboard still target the inference
listener, not the management port. Local clients use the configured loopback companion port
(or the actual public listener port when the companion has no explicit port).

## Trust and consent boundaries

- Provider and OAuth credentials stay on the hub. Never copy them into a client, image layer,
  service definition, support bundle, screenshot, or command line.
- The data admission token is delivered through the owner-only `service-api-token` file or
  `OCX_API_TOKEN_FILE`. It is not a management credential.
- A configured client's `allowedModels` must include both the executor and any separately billed
  Advisor model used by managed native Anthropic Messages. Bare model IDs and the hub's configured
  `provider/model` names are accepted. A disallowed or unnamed Advisor destination returns HTTP 403
  before provider dispatch; provider-only and unrestricted keys retain their existing scope.
- Memory summarization uses the native `openai` provider. The service chooses the model.
  A key that excludes this provider or specifies a model allowlist receives HTTP 403.
- GitHub Copilot Auto rechecks the concrete model selected during negotiation and
  renewal. A model outside the client's allowed scope ends the request with
  `model_not_allowed_for_key` (HTTP 403 before streaming, or a terminal error in
  an already-started stream). Credential rotation or a fallback target cannot
  override that refusal.
- A raw management admin token can perform ordinary administration, but it cannot mint a browser
  session or authorize consent-bearing actions such as starring the repository. Those actions
  require a server-issued `gui-session`, matching browser origin, and CSRF token.
- `Tailscale-User-Login` is trusted only on the separately bound management ingress. The same header
  on the public listener is ignored. `remoteGui.allowedTailscaleUsers` controls session issuance; it
  does not create a new general-purpose principal.

## Roles and direct data flow

`standalone` keeps data and management on one machine. A `hub` owns provider credentials, the
catalog, and usage records. A `client` stores only its connection metadata and one per-client data
key. Codex and Claude traffic goes directly from the client to the hub data listener; it is not
tunneled through the dashboard or the loopback management relay.

Connect with exactly one transient authority source. The authority is read from stdin and is never
written to config or the token file:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the one-time code without echoing it or putting it in shell history.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --pairing-code-stdin
unset pairing_code
ocx connect status
ocx sync
```

Stopping a hub preserves its server catalog for clients that sync after restart. If local Codex
still uses that file through `model_catalog_json`, shutdown restores its native rows. Before and after
an upgrade, compare routed model slugs in authenticated `GET /v1/catalog` responses. A healthy
`/v1/models` response alone does not verify the catalog clients download.

Human-readable readiness diagnostics show control characters in catalog values as visible hexadecimal escapes, both when you first connect and when `ocx sync` refuses a refreshed hub catalog. Structured JSON status retains the original diagnostic value.

You do not have to assemble that line by hand. `ocx hub invite`, run on the hub, mints the code and
prints the exact command — including both origins — for the machine that is joining. See
[Inviting another machine](#inviting-another-machine).

The hub automatically issues a per-client key. The client writes it to the existing owner-only
`service-api-token` file, never `config.json`. While connected, usage comes from the hub usage store
filtered to that client's stable `apiKeyId`. After disconnect, usage comes from the local store.
OpenCodex does not mirror usage between the two stores.
`ocx service uninstall` removes the local service but preserves an existing key when the client is
connected, its connection metadata is invalid or mismatched, or a pending connection marker matches
the current key. A valid marker for an older key does not retain an unrelated service key.
If a marker is unsafe, malformed, or unreadable, token cleanup cannot be verified;
the command warns instead of claiming the key was kept. Use `ocx disconnect` to remove a connected
client's local key and state.

If a client saved a remote `http://` Hub URL before the secure transport rule, its Hub
operations now return `insecure_http_refused`. Run `ocx disconnect` locally, then reconnect
to the Hub with `https://` (or use loopback HTTP when both sides are on the same machine).

Rotate a connected client with a fresh transient authority:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: choose one authority source.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect rotate --pairing-code-stdin
unset pairing_code

# Alternatively, only over HTTPS, use the management admin token:
read -r -s -p 'Admin token: ' admin_token; printf '\n'
printf '%s\n' "$admin_token" | ocx connect rotate --admin-token-stdin
unset admin_token
```

Rotation keeps the old and new data keys valid for at most ten minutes under the same `apiKeyId`.
The client backs up the old token as `service-api-token.prev`, atomically installs and probes the new
key, then commits. If a commit response is uncertain, rerun the rotate command with transient
authority; recovery probes both files before committing or restoring. Never delete either file when
recovery reports that both candidates were rejected.

`ocx disconnect` is local and works while the hub is offline. It restores local client state and
does not revoke the hub key. After disconnect, revoke that key from **Route → API Keys** on
the hub. `ocx connect revoke --admin-token-stdin` is available only while still connected and uses
the persisted `apiKeyId`; it accepts no id override. Browser session logout/expiry is separate from
data-key rotation, revocation, and disconnect.

### What a connected client shows

`ocx connect` and `ocx connect status` check catalog readiness against the first valid local
Codex runtime in selection order. Failed preferred candidates can fall back, but lower-priority
alternatives are not probed after a valid runtime is selected. This check leaves the saved runtime
selection unchanged. General `ocx status` still discovers alternatives for runtime diagnostics.

A Codex older than 0.138.0 cannot read a catalog with a reasoning level it does not know. If no other
installed Codex can read the hub's catalog, `ocx connect` and `ocx sync` remove only the levels it
cannot use from the copy on this machine. The same applies to the level `persistent` before Codex
0.177.0. A model without any usable level is left out. Upgrade Codex and run `ocx sync` to get the full
list back. If OpenCodex cannot find out which Codex is installed, it removes only levels that are new to
OpenCodex, because an older Codex would not load the catalog. `ocx doctor` shows which Codex was found.

A model whose list of levels is missing or damaged is also left out, because no Codex can read it.
Correct or remove that model on the hub, then run `ocx sync`. OpenCodex tells you once what changed.

If no model would be left, the hub's catalog is refused, the previous one stays, and the error says what
to do. If this happens on the first `ocx connect`, the machine is not connected yet, so run
`ocx connect` again after the correction.

A client stores no provider credentials and no catalog of its own, so its local config and
credential store are empty by design — and reading them as the truth produces a confident, wrong
answer about what the hub can serve. On a connected client `ocx status` therefore leads with
`State from hub <origin>` and sources the OAuth-logins, providers and delegable-models lines from
the hub over the data plane, tagging the lines that really describe this machine `(local)`: the
proxy, the service, the Codex binary and shim, and the local ports. `ocx status --json` carries the
same answer as `runtimeRole` plus a `remoteHub` block whose `stateSource` is `hub`, `cache`, or
`unavailable` — never the client's own state. An older hub that does not serve `/v1/hub-state`
reports `unavailable` with an instruction to upgrade the hub rather than silently falling back to
local login state, and `ocx config show` on a client prints a `_remoteHub` note saying the
credentials and model availability live on the hub. The hub read uses the per-client data key
only. Provider secrets stay on the Hub.

`ocx status` makes a live hub-state request only when the saved connection still matches the
status snapshot and the data-token file matches that connection. If either check fails, it skips
the request and shows matching cached hub state, or `unavailable` if no matching cache exists.

### Management reads from a connected client

`ocx account list` authenticates to the client listener with the local admin token. The Hub
issues a separate read credential during enrollment with a pairing code or an admin token.
The client stores only the scoped credential in `hub-management-session.json`, with mode
`0600` on POSIX or owner-only access on Windows. Each read also proves possession of the
current enrolled data key. The Hub checks the exact method, path and query before serving
cached or stored information. A cache miss does not start a provider probe or refresh.

| Method | Local path | Allowed query keys |
| --- | --- | --- |
| GET, HEAD | `/api/codex-auth/accounts` | — |
| GET, HEAD | `/api/codex-auth/active` | — |
| GET, HEAD | `/api/oauth/providers` | — |
| GET, HEAD | `/api/oauth/accounts` | `provider` (required) |
| GET, HEAD | `/api/providers/keys` | `name` (required, positional key IDs and status) |
| GET, HEAD | `/api/provider-quotas` | — |
| GET, HEAD | `/api/quota-pool` | `refresh` (accepted and ignored) |
| GET, HEAD | `/api/usage` | `range`, `surface`, `provider`, `model`, `since`, `until` |

The key listing exposes the position, active state and paused state of each row. Use the Hub
directly for durable account IDs, labels and key management. The quota pool serves the cached
`ocx.quota-pool/1` contract used by GOAT.

Usage through the stored credential returns the enrolled key's report without account breakdowns. The `ocx usage` command on
a connected client continues to use the separate data-plane usage report described below.
The dashboard relay applies the same read table and checks the local machine session, Host
and Origin. It uses the caller's own Hub session, with its own pairing bootstrap at
`/api/machine/hub-relay/opencodex-session`. Dashboard sign-out uses
`POST /api/machine/hub-relay/api/session/logout` with the caller's machine and Hub GUI
sessions and their CSRF tokens. The scoped read credential is barred from sign-out.
Open the Hub dashboard directly for other writes and management routes. `ocx stop` targets the local runtime.

Authenticated reads renew the Hub's five-minute idle lease. While the client runtime is
running, it renews the lease once a minute with a passive read. Rotation replaces the credential and invalidates the old key generation on the
Hub. Online `ocx disconnect` revokes the relay credential on the Hub and deletes the local file.
If the Hub cannot confirm revocation, disconnect still completes locally and the Hub expires
the credential five minutes after its last authenticated read. The enrolled data key has a
separate revocation step, described above.

`ocx connect status` reports the local file. If the lease expires or the Hub restarts, reads
with the stored credential return `401`. Use a fresh pairing code with
`ocx connect rotate --pairing-code-stdin` to provision a new credential. Pairing requires the
client browser origin in the Hub's `corsAllowOrigins`.

## Linux systemd or macOS launchd

Bind the data listener to the hub's Tailscale address, enable the loopback companion so the hub's
own processes reach that same port without a credential, and publish management separately. The
values below are examples:

:::danger[Use a dedicated single-tenant host]
The loopback companion is unauthenticated: every process and OS user on this machine can use the
hub's provider credentials and account quota, and can exhaust the shared turn capacity that
authenticated remote clients depend on. Do not enable it on a shared or multi-tenant host. If the
host is shared, leave the `unauthenticatedLoopbackListener` setting disabled and do not run the hub's local
integrations.

Binding to `127.0.0.1` means the kernel refuses remote connections, but it does not stop a browser:
a page you visit can make your browser connect to `127.0.0.1`. The listener therefore applies the
same `Host` and `Origin` checks as an ordinary loopback bind.
:::

:::caution[Create the `hub` and `remoteGui` objects only when they are absent]
`ocx config set hub '{…}'` and `ocx config set remoteGui '{…}'` replace the whole object, so on an
existing installation they silently drop the settings already there. Check first: `ocx config get hub`
and `ocx config get remoteGui` answer `config path not found` when the object is absent, and print it
when it exists. Only then is the `'{}'` seed line below safe to run; when the object exists, skip it
and use the nested `hub.<field>` form, which itself fails with `config parent path not found: hub`
when a parent is genuinely missing. Setting a nested array or object field such as
`hub.managementIngress` or `remoteGui.allowedTailscaleUsers` also replaces that field rather than
merging into it, so read the current value before you overwrite one.
:::

```bash
ocx config set runtimeRole hub
ocx config set hostname 100.64.0.10
ocx config set corsAllowOrigins '["http://localhost:10100"]'

# A fresh standalone config has no `hub` or `remoteGui` object, and `ocx config set` does not
# create a missing parent: a nested set fails with `config parent path not found: hub`. Setting
# `runtimeRole` does not create it either. Create each object first, then set its fields.
ocx config set hub '{}'
ocx config set remoteGui '{}'
ocx config set hub.managementPublicOrigin '"https://hub-name.tailnet-name.ts.net"'
ocx config set hub.dataPublicOrigin '"https://hub-name.tailnet-name.ts.net:8443"'
ocx config set hub.managementIngress '{"enabled":true,"port":10101}'
ocx config set remoteGui.allowedTailscaleUsers '["operator@example.com"]'

# One port. Remote machines dial 100.64.0.10:10100 with their own key; the hub's own local
# processes dial 127.0.0.1:10100 with no credential, on that same port.
ocx config set unauthenticatedLoopbackListener '{"enabled":true}'

# No token to export: install provisions the hub's own data-plane token. See below.
ocx service install
ocx service status
ocx status                # the "Hub:" block summarizes every line above
```

On a genuinely empty configuration you can set each object in one call instead:

```bash
ocx config set hub '{"managementPublicOrigin":"https://hub-name.tailnet-name.ts.net","dataPublicOrigin":"https://hub-name.tailnet-name.ts.net:8443","managementIngress":{"enabled":true,"port":10101}}'
ocx config set remoteGui '{"allowedTailscaleUsers":["operator@example.com"]}'
```

Use that form only when the object does not exist yet, as the `ocx config get` check above decides.
A whole-object set **replaces** the object rather than merging into it, so running it against a
config that already had `hub.managementIngress` silently drops the ingress. When you are adapting an
existing configuration, set one field at a time — the parent is already there, so the nested form
works and touches nothing else. Setting a nested array or object field replaces that field too.

Two details that decide whether a line is accepted. The value is parsed as JSON first and falls
back to the raw string, which is why a URL is written as `'"https://…"'`: objects, arrays, booleans
and numbers must be valid JSON. And `hub` and `remoteGui` are strict, so a mistyped key is rejected
at write time as `schema_invalid: hub.<field>` instead of becoming a setting that never takes
effect. `managementPublicOrigin` and `dataPublicOrigin` must each be a bare origin with no path,
query or fragment.

### The data-plane token provisions itself

There is no `export OPENCODEX_API_AUTH_TOKEN=…` step before `ocx service install`. On a non-loopback
bind the installer resolves the hub's data-admission token by precedence and writes the result to
the owner-only `service-api-token` file, mode `0600`:

1. **`OPENCODEX_API_AUTH_TOKEN`**, when the installing shell exports one. An operator who wants to
   own that value keeps owning it.
2. **The existing `service-api-token` file.** Reusing it is what makes `ocx service install`,
   `ocx service repair` and a restart idempotent; regenerating would silently invalidate every
   per-client key already exchanged against the old value. A reused file is re-checked, not
   trusted — see the admin-token paragraph below.
3. **32 fresh random bytes, hex.** This is the branch that removes the manual step.

The command prints the **path**, never the value. The launchd plist and the systemd user unit read
that protected file when the process starts; neither embeds the literal token. Do not paste the
value into `ocx config show`, unit/plist output, screenshots, or support bundles. A foreground
`ocx start` on the hub reads the same file, so it binds the non-loopback hostname without an
exported token either.

A **management admin token** is refused wherever it turns up, and the refusal names the remedy for
that place. In `OPENCODEX_API_AUTH_TOKEN`: `unset OPENCODEX_API_AUTH_TOKEN` and rerun. In the
reused `service-api-token` file — the shape of the original incident, and still reachable on a
machine where the admin token was once pasted there by hand — delete the file and run
`ocx service repair`, because unsetting a variable says nothing about a file. Both checks run
ahead of the loopback short-circuit, so a loopback install is checked too: the launch wrapper
reads that file into `OPENCODEX_API_AUTH_TOKEN` whatever the hostname, which is what fences the
management API closed at boot.

The two planes are different credentials — the data token admits `/v1/*` callers and administers
nothing. Since the service provisions its own token, there is no reason to export either one.
`ocx service repair` never demands the variable again once the file exists.

`ocx status` reports the token's state without its value: `present (file)`, `unsafe (file)` (it
exists but is not owner-only — fix the permissions), `admin-collision (file)` (the incident shape;
the block adds the consequence and the fix), or `missing`. The state is always about the **file**,
because the launch wrapper overwrites the environment from it before exec — a separate sub-line
reports `OPENCODEX_API_AUTH_TOKEN` being set in your shell, since that is what a foreground
`ocx start` in that shell would use.

### One port, and the ported alternative

`unauthenticatedLoopbackListener: {"enabled": true}` with **no** `port` is the *companion* form: a
second socket on `127.0.0.1:<proxy port>` — the same port number the public listener uses on the
tailnet address. That is the address every local integration already writes, so nothing on the hub
has to be taught a new port, and one port stays the whole remote data surface.

The companion form is accepted only when `hostname` is a specific non-loopback, non-wildcard
address. On `127.0.0.1`, `localhost`, `0.0.0.0` or `::` the public listener already holds that
loopback address, so opencodex refuses the pair at write time and again at startup — naming the
collision — rather than letting the second bind fail. On those binds you do not need the listener at
all: a loopback bind already admits local callers.

The older *ported* form still works and is the alternative when you want the two surfaces on
separate ports:

```bash
ocx config set unauthenticatedLoopbackListener '{"enabled":true,"port":10104}'
```

The ported form is the same unauthenticated surface: the dedicated-host warning above applies to
this command too.

With a `port` set, the local integrations follow the listener and write `http://127.0.0.1:10104`
instead. The port must differ from the proxy port and is never OS-assigned: an ephemeral port would
change across restarts while already-running app-servers kept the previous `base_url`.

**Restart the proxy after changing this field.** The sockets are bound once at startup and the local
client files are written from the resolved value, so a running hub keeps its old answer. On a ported
hub that is the difference between `ocx claude` reaching the listener and getting a `404` from it. On
a background service the verb is `ocx service restart`, which always restarts — see
[macOS service operations](#macos-service-operations). `ocx restart` is a different verb: it bounces
the proxy process you started yourself, not the service the manager supervises.

### The hub's own local clients

A hub used to be the one machine that could not use itself: `ocx claude`, Claude Desktop, Cursor,
the `system-env` injection and the routed vision helper all dial `http://127.0.0.1:<port>`, which
does not exist when the listener is bound to a tailnet address. With the loopback listener enabled
they work on the hub:

```bash
ocx sync          # the hub now writes its own Codex/Grok blocks
ocx claude        # Claude Code wired to the hub's own loopback address
```

The listener carries inference wires only: `POST /v1/responses` and its WebSocket upgrade,
`POST /v1/responses/compact`, `POST /v1/messages`, `POST /v1/chat/completions`,
`POST /v1/alpha/search`, `GET /v1/models`, and the realtime voice surface.
`POST /v1/messages/count_tokens` is deliberately **not** admitted, so Claude Code falls back to
local token estimation — a cosmetic loss, not a broken launch. `/api/*`, `/healthz`, `/readyz` and
the dashboard all return `404` there: local management reads such as `ocx claude`'s discovery call go
to the authenticated management surface with a management credential, never to an unauthenticated
socket. That is why the management ingress and this listener remain two different things.

With the listener **off**, a hub deliberately does not rewrite its own client configs, and every
skip names the gate that stopped it:

```text
This machine is a hub; it does not rewrite its own Codex/Grok/Claude configs unless
unauthenticatedLoopbackListener is enabled.
```

That sentence means the hub gate, not your `clientIntegrations` toggle. `ocx ensure` leaves an
existing managed Grok block in place when it is gated rather than stripping it, and
`ocx restore back` reports the gate instead of blaming a competing writer.

### Acceptance on the data plane

Prove liveness and readiness on the public data listener:

```bash
curl --fail --silent http://100.64.0.10:10100/healthz
curl --fail --silent http://100.64.0.10:10100/readyz
```

A `200` from `/healthz` proves only that the process is alive. Deployment acceptance also requires
`/readyz`, an authenticated `GET /v1/catalog`, and one real routed response.

## Tailscale Serve

First prove the management socket is loopback-only, then publish it through Serve:

```bash
ss -ltnp | grep 10101        # Linux: expected 127.0.0.1:10101 only
lsof -nP -iTCP:10101 -sTCP:LISTEN  # macOS: expected 127.0.0.1 only

tailscale serve --bg --https=443 http://127.0.0.1:10101
tailscale serve status
```

Set `hub.managementPublicOrigin` to the exact HTTPS origin shown by Serve. Add the operator's exact
Tailscale login to `remoteGui.allowedTailscaleUsers`; an empty list means no remote identity can mint
a session. Verify both directions:

```bash
# Negative: the loopback-only port must not be reachable through the node's tailnet address.
curl --fail --connect-timeout 3 http://100.64.0.10:10101/ && echo "unexpected exposure"

# Transport only: an identity-required dashboard may reject curl; verify it in an allowed user's browser.
curl --fail --silent --show-error https://hub-name.tailnet-name.ts.net/ >/dev/null
```

The positive browser test must use a real signed-in Tailscale session; a bare `curl` may not carry the
identity headers needed for automatic session issuance. Pairing remains the fallback when the HTTPS
frontend cannot provide trustworthy Tailscale identity.

**Remember this device** works on this management origin: the hub's management listener is the
trusted ingress, so a dashboard opened at `hub.managementPublicOrigin` can remember a device. A
standalone instance behind its own TLS-terminating proxy has no such listener; it can remember devices
only after you set `dashboardTrustedProxy` (see
[Remember behind a reverse proxy](/guides/web-dashboard/#remember-behind-a-reverse-proxy)). A hub
ignores that setting.

### Giving the data listener TLS

The Serve mapping above publishes the **management** ingress only. That ingress never serves
`/v1/*`, `/healthz` or `/readyz`, so on its own it does not give a remote client a usable data
plane. opencodex also terminates no TLS of its own: the listener is plain HTTP and HTTPS is always
an operator-owned frontend.

Serve can be that frontend for the data plane too, on a second HTTPS port. On macOS it needs one
extra hop, because Tailscale Serve proxies only to `127.0.0.1` — it cannot target the listener you
bound to the node's own tailnet address, and the App Store build of the macOS client refuses a
remote destination outright. Run a loopback forwarder on the hub and point Serve at that:

```bash
# Any loopback TCP forwarder works; socat is one. Pick a port the hub is not already using:
# with the loopback companion enabled, 127.0.0.1:10100 belongs to opencodex itself.
socat TCP-LISTEN:10110,bind=127.0.0.1,fork,reuseaddr TCP:100.64.0.10:10100 &

tailscale serve --bg --https=8443 http://127.0.0.1:10110
tailscale serve status   # expect both mappings: 443 -> 10101, 8443 -> 10110
```

**Do not point Serve at the loopback companion listener instead.** It is a real socket on
`127.0.0.1:10100`, so the mapping would be created and then fail the same way the trap below
describes: the companion runs the loopback admission policy, which requires a loopback `Host`
header, and Serve forwards `Host: hub-name.tailnet-name.ts.net`. The companion exists for processes
*on* the hub, which send a loopback `Host` of their own. The forwarder carries the tailnet-bound
listener, whose credential admission and `Host` handling are what a TLS frontend needs.

Serve accepts a limited set of HTTPS ports; confirm the mapping was actually created with
`tailscale serve status` rather than assuming the port was allowed.

Give the forwarder the same lifetime as the hub. A backgrounded shell job dies on reboot while the
service comes back up, which leaves a hub that is running and unreachable over TLS; run it from
launchd or systemd alongside `ocx service install`.

Then connect with the two origins stated separately. The positional URL is the **data** origin —
it is where `/readyz` and `/v1/catalog` are fetched — and `--management-url` is the dashboard
origin used for pairing and key issuance. They do not have to share a port:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the one-time code without echoing it or putting it in shell history.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --pairing-code-stdin
unset pairing_code
```

Record those two origins on the hub as `hub.dataPublicOrigin` and `hub.managementPublicOrigin`, and
`ocx hub invite` will print them for you instead of asking you to remember them.

When `--management-url` is omitted it is taken from the `/readyz` response, which reports
`hub.managementPublicOrigin`. Setting it explicitly is clearer when the two origins differ.

**Do not shortcut this by binding the data listener to `127.0.0.1`.** A loopback bind is how
opencodex recognizes a purely local deployment: it stops requiring a data credential, and it starts
requiring the request's `Host` header to be loopback as well. A TLS frontend forwards
`Host: hub-name.tailnet-name.ts.net`, so `/v1/catalog` answers `403 origin_rejected` — while
`/readyz`, which does not run that check, still returns `200`. The deployment looks healthy and
cannot serve a model. Nothing in the request path reads `X-Forwarded-Host`, so the frontend cannot
repair it. Keep the listener on the tailnet address, where credential admission stays on and the
`Host` check does not apply.

That trap is about the **bind**, and it is still true. Getting a `127.0.0.1` socket on a hub for the
hub's own processes is a different problem, and
[`unauthenticatedLoopbackListener`](#one-port-and-the-ported-alternative) is the sanctioned answer to
it: the public bind stays on the tailnet address with admission on, and a second socket serves local
callers. It is not a TLS target, for the reason given above.

Binding `0.0.0.0` also works and removes the need for a forwarder, since the listener is then
reachable on loopback as well. It publishes the data port on every interface, so prefer it only
where the host has no other network you care about — and note that the companion form of
`unauthenticatedLoopbackListener` is refused on a wildcard bind, because the public listener already
holds `127.0.0.1:<port>` there.

Re-run the acceptance checks against the HTTPS data origin once Serve is up: `/readyz`, an
authenticated `GET /v1/catalog`, and one real routed response.

### Operator-owned ts.net certificate proxy

If you operate your own TLS proxy, obtain a certificate only for the full ts.net FQDN:

```bash
tailscale cert hub-name.tailnet-name.ts.net
```

Protect the private key, renew it through Tailscale's supported mechanism, and proxy only to
`127.0.0.1:10101`. A generic TLS proxy does not supply trustworthy Tailscale identity. Do not
fabricate `Tailscale-User-*` headers; use the single-use, origin-bound pairing flow instead.

## Inviting another machine

Run this on the hub rather than writing an `ocx connect` line by hand:

```bash
ocx hub invite
```

It mints a single-use, short-lived pairing code and prints the command to run on the other machine.
To keep the code out of shell history, read it silently and pass it through stdin:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash, on the other machine:
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 --management-url https://hub-name.tailnet-name.ts.net --pairing-code-stdin
unset pairing_code
```

The data origin comes from `--data-url`, then `hub.dataPublicOrigin`, then the bind address. That
last fallback only works when the bind **is** an address another machine can dial: on a loopback or
wildcard bind it would resolve to `http://localhost:<port>`, which tells the other machine to dial
itself and spends the single-use code for nothing, so `invite` refuses instead and prints the
`ocx config set hub.dataPublicOrigin` line (plus the per-invite `--data-url` form). An explicit
`--data-url` or `hub.dataPublicOrigin` is never second-guessed — a loopback data origin is
legitimate over an SSH tunnel.

The management origin is `hub.managementPublicOrigin`, and on `invite` the `--management-url` flag
is a **confirmation, not an override**: the grant is bound to the configured origin and the
exchange compares against it, so a value that differs is refused with both origins named rather
than printing a code the hub would then reject.

Every successful invite also prints the **bound browser origin** on stderr. A grant is bound to one
origin, and a remote `ocx connect` presents `Origin: http://localhost:<its own configured port>`,
so if the bound origin is not the default `http://localhost:10100` the other machine has to already
be running on that port before it runs the line — otherwise the hub refuses the exchange and the
code is spent. The note says which port, and offers admitting the default origin instead.

`invite` refuses *before* minting anything when the setup cannot work — a `runtimeRole` that is not
`hub`, a missing `hub.managementPublicOrigin`, a plaintext non-loopback management origin, a
malformed `--data-url`, a data origin that would be this machine's own loopback, or no running
attested proxy. One precondition deserves its own paragraph.

**`corsAllowOrigins` has to name the joining machine's local browser origin.** `ocx connect` sends
`Origin: http://localhost:<its own proxy port>` when it exchanges the grant, and grants are
origin-bound, so only `hub.managementPublicOrigin` itself or a loopback entry of `corsAllowOrigins`
can ever match. With neither present, `invite` exits non-zero, mints nothing, and names the exact
command:

```bash
ocx config set corsAllowOrigins '["http://localhost:10100"]'
```

Use the port the **joining** machine's proxy listens on; `10100` is the default. The setup block
above already sets it. A whole-array set replaces the array, so when the hub already has entries
run the line `invite` prints — it carries the existing ones plus the new origin. `ocx config get
corsAllowOrigins` shows what is there now.

`invite` picks the origin from the config file, but a running hub checks it against the config it
is running with: `hub.managementPublicOrigin` is applied only at start, and a `corsAllowOrigins` edit
may not reach the running hub until it restarts. After changing either, restart the hub before
inviting; `ocx config set` prints a reminder for both keys and for `hub.managementIngress`.

`ocx hub invite --json` emits `{ code, expiresAt, dataUrl, managementUrl, command }` with `expiresAt`
as ISO 8601. The code is a secret: single-use, five-minute lifetime, rate-limited at the hub, and not
to be persisted, logged, or pasted into an issue. `--clients codex,claude` picks which client configs
the printed command will point at the hub.

`invite` is a convenience over the existing pairing flow, not a second mechanism. It drives the same
attested local route `ocx gui pair` uses, so it needs no admin token and nothing has to be exported
into your shell. Everything in [Roles and direct data flow](#roles-and-direct-data-flow) about
rotation, revocation and disconnect applies unchanged to a machine that joined this way.

## macOS service operations

`ocx service install` and `ocx service repair` are safe to re-run against a live hub. A repair
renders the plist first and compares it: when the rendered bytes equal the bytes on disk, the token
file is unchanged, and `launchctl print` reports the job loaded from that plist, the repair re-asserts
`0600`, refreshes its install state, prints `service is already loaded from the current plist;
nothing to do.` and returns — launchd is never touched. Earlier builds evicted a healthy job
unconditionally, which made a diagnostic command an outage.

**`ocx service restart` is the verb that always restarts.** It is no longer an alias of `repair`. It
runs the same refresh, and when that reloaded nothing — the healthy, unchanged case above — it
restarts the already-loaded job in place with `launchctl kickstart -k`, re-reads `launchctl print` to
confirm the job survived, and prints one line:

```bash
ocx service restart
# ℹ️  service restarted (launchctl kickstart -k gui/501/com.opencodex.proxy).
```

That is what to run after changing `unauthenticatedLoopbackListener`, `hostname` or `port`. The
kickstart opens no eviction window, so it is not the outage the old unconditional repair was.

A bare `ocx service` still selects `repair`, not `restart`: it is an idempotent "make it current",
not a request to bounce a healthy hub. Use `ocx service repair` for the case it is actually for — a
job loaded from an older plist, or not loaded at all — and expect it to keep doing nothing on a
healthy one.

`launchctl kickstart -k gui/$(id -u)/com.opencodex.proxy` by hand, or `ocx service stop` followed by
`ocx service start`, both still work and the error path names the first one as a fallback. Neither is
the recommended route any more.

Either verb also recovers a job you booted out by hand. `launchctl bootout` returns before the
process exits, and while the old process drains `launchctl print` already reports the job absent —
so an immediate re-bootstrap can still fail with `Bootstrap failed: 5`. The recovery round waits
between a bounded number of attempts instead of retrying once, so
`launchctl bootout gui/$(id -u)/com.opencodex.proxy` followed by a single `ocx service restart` or
`ocx service repair` serves on the first call. A teardown that never finishes still reaches the
diagnostic error rather than hanging.

Linux and Windows never had this gap: `ocx service restart` there ends in `systemctl --user restart`
and a stop-then-start of the scheduled task respectively, whichever verb asked.

`ocx service status` distinguishes four launchd states, and the last one is the one people misread:

| Summary | Meaning |
| --- | --- |
| `installed and loaded` | A domain answers and runs the command this plist bakes. Nominal. |
| `installed and loaded from an OLDER plist` | The job is running, from a definition that no longer matches. This is what `ocx service repair` is for. |
| `installed, not loaded` | Every domain answered "absent", which is proof the job is gone. Repair re-registers it. |
| `installed; launchd state could not be verified` | `launchctl` could not be asked — for example from a context that cannot reach the `gui/<uid>` domain. This is **not** evidence the hub is down: nothing recommends a repair, and an unanswerable probe never marks a running proxy as dead. |

A probe that could not run used to be reported as "not loaded", which told operators to repair a
serving hub and let the updater start a competing proxy on the service's own port.

## Headless OAuth

Disable browser launch on the hub:

```bash
ocx config set oauthOpenBrowser false
```

1. From the authenticated remote dashboard or management client, start `POST /api/oauth/login` for
   the provider. The hub returns the authorization URL and instructions without opening a browser.
2. Open the URL on the operator's machine and authorize there.
3. If the loopback callback cannot reach the hub, paste the final redirect URL or code into the
   dashboard/CLI. It sends `POST /api/oauth/login/code` with `{provider,input}`.
4. Poll the existing status endpoint until complete, then make a routed model request.

For ChatGPT/Codex pool accounts, a hub can require the device-code flow instead, so no localhost
callback login is ever started:

```bash
ocx config set codexAuthMethod device-only
```

A running hub keeps the login method it started with, so restart it (`ocx restart`, or restart the
pod) to apply the change; `ocx config set` says so. Adding or re-authenticating a pool account from the dashboard, or with
`ocx account login openai [--id <account-id> --reauth]`, then shows a verification URL and a short
code to enter on any other device. With `--json`, add `--no-wait`: the login returns the `url` and `deviceCode`
at once, and a JSON wait is refused (and its flow cancelled) because it would print neither until the end; `--code` is
refused the same way. Remove the setting with `ocx config unset codexAuthMethod`, then restart again.

Never put the OAuth code in shell argv, logs, issue text, screenshots, or deployment evidence. The
manual-code route keeps its existing unknown-provider, no-active-flow, invalid-code, and 4096-byte
input checks.

## Docker Compose

opencodex does not publish an official container image. The repository does maintain a source-build
[`Dockerfile`](https://github.com/lidge-jun/opencodex/blob/dev/Dockerfile),
[`compose.yaml`](https://github.com/lidge-jun/opencodex/blob/dev/compose.yaml), and a narrow
`.dockerignore`. The build pins the multi-platform Bun 1.5.0 image index by digest, runs the proxy as
the non-root `bun` user, keeps the root filesystem read-only, drops Linux capabilities, and publishes
only the data listener on the host's `127.0.0.1:10100` by default. The foreground process uses
`OCX_SERVICE=1`, so stopping or recreating the container preserves routed Codex state instead
of restoring a native desktop configuration. Docker supplies supervision; no OS service manager
is installed in the image. Use Compose to restart/recreate the container; this does not extend
support to every dashboard restart path.

The image seeds a first-run `hub` configuration that binds the container listener to `0.0.0.0`.
Before the first normal start, stream a freshly generated data-plane token into the bootstrap helper.
The helper accepts at most one 4096-byte line, never prints the token, refuses to replace an existing
token, and persists it as the canonical owner-only `service-api-token` in the `ocx-state` volume.

The deployment persists two separate homes: `ocx-state` at `/home/bun/.opencodex` for
OpenCodex configuration, provider credentials and usage, and `codex-state` at
`/home/bun/.codex` for Codex state and `opencodex-catalog.json`. The image and Compose
explicitly set `CODEX_HOME=/home/bun/.codex`, so this catalog path remains writable
with `read_only: true` and survives container recreation. The image creates both
directories for the non-root `bun` user with mode `0700`; existing volume
ownership and permissions are not migrated automatically.

Do not combine `CODEX_HOME` and `OPENCODEX_HOME`: both products use an `auth.json`
filename with different formats. This packaging change adds persistence, not a
catalog generator. Materialize or import a valid catalog into
`/home/bun/.codex/opencodex-catalog.json` before the catalog acceptance check below;
without one, `catalog_not_found` remains the expected response.

Upgrading preserves the existing `ocx-state` volume and adds `codex-state`; no files
are migrated automatically. If a previous workaround placed a catalog directly
under `/home/bun/.opencodex`, back it up and deliberately copy only the catalog to
the new Codex home, preserving owner-only access. Do not copy either product's
`auth.json` over the other. Deployments with a custom `CODEX_HOME` should retain
their explicit environment and writable volume mapping until migration is complete.
When overriding `CODEX_HOME`, mount that exact directory writable and persist the
default catalog at `${CODEX_HOME}/opencodex-catalog.json`. If `model_catalog_json`
explicitly selects another file, that resolved path must also be persisted.

Keep the Compose project name stable during upgrades so the same named volumes are reused.
Mounts with existing foreign ownership, read-only mounts, and mounts using `volume-nocopy`
are not repaired by the image's directory setup. Persist separately selected catalog or SQLite
paths separately; an OS credential store is not backed up by these two volumes.

When running without Compose, explicitly supply both named mounts. Dockerfile `VOLUME`
declarations alone create anonymous volumes that a later `docker run` does not automatically
reuse. These mount options use standalone example names; to reuse Compose data, substitute
its actual project-prefixed volume names:

```sh
--mount type=volume,src=ocx-state,dst=/home/bun/.opencodex \
--mount type=volume,src=codex-state,dst=/home/bun/.codex
```

The host needs Git and Docker Compose for a local clone, or only Docker Compose for a remote Git
context. Bun and a manual preparation step are not required. The build-only
manifest stage derives the canonical inventory from the selected Git snapshot, writes the untracked
`src/generated/compatibility-version.json`, and verifies every recorded SHA-256 against the read-only
build context before source `COPY` instructions can dereference a symlink. The copied runtime files
are verified again inside the image. Git metadata is admitted only for that bind mount; no `COPY`
places `.git` in an image layer, and the Git executable remains confined to the manifest stage.

"Git metadata" here means two files. The canonical inventory comes from `git ls-files`, which reads
the index and never opens an object or a ref, so the build context admits only `.git/index` and
`.git/HEAD` — about 1 MB, rather than the repository's full object store. The manifest stage copies
them into a scratch Git directory it owns and supplies the empty `objects/` and `refs/` directories
Git's repository check requires. A context with neither a manifest nor a Git index fails the build
with a message naming both supported inputs; it never falls back to a placeholder.

An existing host-generated manifest remains compatible: the build verifies and uses it instead of
silently replacing it. Missing or mismatched files, extra source files absent from the manifest, and
symlinks (including parent directories) fail the build. The inventory requires `package.json`,
`bun.lock`, and `scripts/model-metadata.source.json`; the generated manifest itself is the only source
file exempt from the inventory. Do not commit or hand-edit it.

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
```

For a remote Git context, set the BuildKit built-in argument that retains Git metadata. For example,
replace the service's build block with:

```yaml
services:
  hub:
    pull_policy: build
    build:
      context: https://github.com/lidge-jun/opencodex.git#dev
      dockerfile: Dockerfile
      target: runtime
      args:
        BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1"
```

Set an alternate host port without changing the container's fixed `10100` listener:

```bash
OPENCODEX_PORT=10190 docker compose up -d
```

Remote access is an explicit opt-in. Set `OPENCODEX_BIND_ADDRESS` to the host's LAN or Tailscale
IP, or use `0.0.0.0` to publish on **all** host interfaces:

```bash
OPENCODEX_PORT=10190 OPENCODEX_BIND_ADDRESS=0.0.0.0 docker compose up -d
```

Use a firewall and an authenticated TLS/tailnet frontend before exposing the port. The bind
override changes only the host publication; the container listener remains `0.0.0.0:10100`.
Each of these variables applies only to the command that carries it, so keep both overrides on
every later Compose invocation that recreates the hub — or persist them in the Compose
environment — or the recreated service returns to the default port. To update
an existing deployment, back up both volumes first and follow
[Upgrade and roll back the container](#upgrade-and-roll-back-the-container);
do not repeat the one-time token initialization.

Configure providers with the dashboard through an operator-owned management frontend, or with
one-shot CLI commands that share the state volume. The commands below distinguish first-run initialization from later field updates.
Replace the example origins and identity before enabling them:

**Fresh volume only:** the seed declares runtimeRole=hub, but has no `hub` or `remoteGui` object. The token bootstrap does not create them. The initial whole-object writes below **replace** those objects: do not run them on a configured volume, where they could erase `hub.managementIngress` or other saved settings. Replace both example origins and the allowed identity first; the CORS origin is the joining machine's local proxy port.

```bash
docker compose run --rm hub bun run src/cli/index.ts config set hub '{"managementPublicOrigin":"https://hub-name.tailnet-name.ts.net","dataPublicOrigin":"https://hub-name.tailnet-name.ts.net:8443","managementIngress":{"enabled":true,"port":10101}}'
docker compose run --rm hub bun run src/cli/index.ts config set remoteGui '{"allowedTailscaleUsers":["operator@example.com"]}'
docker compose run --rm hub bun run src/cli/index.ts config set corsAllowOrigins '["http://localhost:10100"]'
docker compose restart hub
```

On an already configured volume, inspect the saved objects first and update only the intended fields instead. The nested writes preserve sibling fields; the allowed-user array replaces that array, so include every identity you intend to keep. If an object is absent, use the fresh-volume initializer for that absent object only. For an existing CORS list, retain its current entries and add the joining origin as described under [Inviting another machine](#inviting-another-machine).

```bash
docker compose run --rm hub bun run src/cli/index.ts config set hub.managementPublicOrigin '"https://hub-name.tailnet-name.ts.net"'
docker compose run --rm hub bun run src/cli/index.ts config set hub.managementIngress '{"enabled":true,"port":10101}'
docker compose run --rm hub bun run src/cli/index.ts config set remoteGui.allowedTailscaleUsers '["operator@example.com"]'
docker compose restart hub
```

The container listener binds `0.0.0.0`, so it is already reachable on the container's own loopback
address and the companion form of `unauthenticatedLoopbackListener` does not apply there — it is
refused on a wildcard bind. The token bootstrap above is the container equivalent of the service's
own provisioning step, and it likewise runs once.

Do not put a token in `ARG`, `ENV`, `COPY`, Compose YAML, image history, or command arguments. Do not
mount the Docker socket, the host's home or Codex home, SSH agent, or provider-key files. A management
ingress bound to `127.0.0.1:10101` inside the container is reachable only by a TLS/tailnet frontend
in the same network namespace; never publish `10101` as a shortcut.

After the container is healthy, run a separate readiness promotion check:

```bash
docker compose exec hub bun -e \
  "const r=await fetch('http://127.0.0.1:10100/readyz');console.log(r.status,await r.text());if(!r.ok)process.exit(1)"

docker compose exec hub bun -e \
  "const t=(await Bun.file('/home/bun/.opencodex/service-api-token').text()).trim();const r=await fetch('http://127.0.0.1:10100/v1/catalog',{headers:{'x-opencodex-api-key':t}});console.log(r.status);if(!r.ok)process.exit(1)"
```

Then send one real authenticated routed response with a configured model. If the secret is absent or
unreadable, a non-loopback hub must not be accepted as ready. Never treat liveness alone as proof.

`docker compose down` removes the container and network but retains both named volumes. Treat
`docker compose down --volumes` as destructive: it deletes configuration, OAuth credentials, usage
history, the data-plane token, and persisted Codex state together.

Cross-platform CI builds the source image and checks startup, data-plane token admission, and
container recreation using an isolated Compose project with throwaway credentials. It verifies that
both named volumes and a synthetic catalog survive replacement. This check does not validate a
real provider account, OAuth callback, custom mount migration, or every CPU architecture; perform
the authenticated routed-response check above for your deployment.

### Upgrade and roll back the container

**Before every upgrade**, stop the hub, keep the current image under a second tag and copy both volumes to
one file:

```bash
test ! -e ocx-before-upgrade.tar && test ! -d ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:local opencodex:before-upgrade &&
docker image tag opencodex:local opencodex:upgraded &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  sha256sum < "$part/tar" > "$part/sha256" &&
  mv -f "$part/sha256" ocx-before-upgrade.sha256 &&
  mv -f "$part/tar" ocx-before-upgrade.tar) && echo "backup complete"
```

Continue only after it prints `backup complete`. The command does nothing if `ocx-before-upgrade.tar` already exists,
so move both files of an earlier upgrade away first. The `.tar` file contains your logins, API keys and the data-plane
token. Keep it private, and delete it when you no longer need it. The `.sha256` file holds its checksum, which is
checked before the backup replaces anything. If your system has no `sha256sum`, use `shasum -a 256` in its place
in both commands.

Then update the source and start the new image:

```bash
docker compose build &&
docker image tag opencodex:local opencodex:upgraded &&
docker compose up -d --wait hub
```

`--wait` succeeds only when the healthcheck passes, which means that `/healthz` answered with status `ok`.
Run the readiness and catalog checks above as well.

On its first start, the new image saves a state snapshot under `backups/` in `ocx-state` before the server
opens anything. The snapshot has `config.json`, the state manifest and the machine-link records. `config.json`
can contain provider API keys, and its copy has the same private permissions. `auth.json`,
`codex-accounts.json` and the token files are never copied. If the snapshot cannot be written and read back, the
server does not start and your state stays as it was. Restarting the same image adds no snapshot. A container
command of your own that replaces the default command skips this step.

:::caution[A restart is not a rollback]
`restart: unless-stopped` starts the same image on the same volumes again. However often the container fails,
Docker does not go back to an earlier image or an earlier state. The healthcheck only reports the failure. To go
back, run the rollback command below.
:::

**Roll back the image and the state** with one command. It uses the new image to restore what the previous image
cannot read, and then starts the previous image. It stops at the first step that fails, and you can
run it again from the start:

```bash
upgraded=$(docker image inspect --format '{{.Id}}' opencodex:upgraded) &&
previous=$(docker image inspect --format '{{.Id}}' opencodex:before-upgrade) &&
docker compose stop hub &&
docker image tag opencodex:upgraded opencodex:local &&
{ test "$upgraded" = "$previous" ||
  docker compose run --rm --no-deps -T hub bun docker/state.ts restore; } &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose up -d --no-build --wait hub
```

Nothing is restored if the previous image can read everything, or if the new image was never built or started.
Otherwise only the settings it cannot read come from the snapshot. Your current logins, API keys and usage history
stay, and every replaced file is kept under `backups/update-…/live/`.

**To go back more than one upgrade**, you need the image from that time. Each backup command moves the tag
`opencodex:before-upgrade` to the current image, so also give the image a tag of its own before every upgrade, for
example `docker image tag opencodex:local opencodex:before-2027-01-15`. List the snapshots with the newer image, which
has the command for it:

```bash
(current=$(docker image inspect --format '{{.Id}}' opencodex:local) &&
  trap 'docker image tag "$current" opencodex:local' EXIT &&
  docker image tag opencodex:upgraded opencodex:local &&
  docker compose run --rm --no-deps -T hub bun docker/state.ts list)
```

In the rollback command, add the name of the snapshot after `restore` and use your own tag in place of
`opencodex:before-upgrade`. An older snapshot is deleted at some point after its image could also read the state of a
later one. If the one you need is no longer listed, only the volume backup from that upgrade leads back to its image,
as described at the end of this section.

| State in the volume | Result with the previous image |
| --- | --- |
| Written by the newer image in formats the previous image reads | It starts and keeps fields it does not know. |
| Has a newer format of a file in the snapshot | It must start after the restore. An image that has this check refuses to start before it. An older image does not check, so always use the command above. |
| Has a newer format of another file, such as a login store | The restore refuses and changes nothing. See what to do then below. |

An image also refuses state that only a later image can read. It then exits before the server starts and leaves
every file as it is.

**If the restore refuses**, read its message first. If a restore did not finish, do not start any image yet. Finish the
restore of the snapshot that the message names, and then run the rollback command again:

```bash
docker compose run --rm --no-deps -T hub bun docker/state.ts restore update-ID
```

If the message says that an image cannot read the current state, no snapshot covers the newer format. The previous image
must not start on this state. Keep using the newer image, which can read it:

```bash
docker image tag opencodex:upgraded opencodex:local &&
docker compose up -d --no-build --wait hub
```

As a last resort, you can replace both volumes with the backup.

:::danger[This brings old logins and old usage records back]
Everything written since the backup leaves the volumes. A login that was renewed since then can be rejected by its
provider, and you then have to sign in again. Budgets and reset credits that were used since then count as unused and
can be spent a second time.
:::

First save the current volumes, and continue only after it prints `current state saved`:

```bash
test ! -e ocx-rejected.tar &&
docker compose stop hub &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  mv -f "$part/tar" ocx-rejected.tar) && echo "current state saved"
```

Then replace them. The first two lines compare the backup with its checksum. If they fail, nothing is replaced, and you
must not use this backup. If a later step fails, run this command again:

```bash
test -s ocx-before-upgrade.sha256 &&
sha256sum < ocx-before-upgrade.tar | cmp - ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose run --rm --no-deps -T hub sh -c \
  'find /home/bun/.opencodex /home/bun/.codex -mindepth 1 -delete && tar -C /home/bun -xpf -' \
  < ocx-before-upgrade.tar &&
docker compose up -d --no-build --wait hub
```

Three details apply to all these commands:

- With `pull_policy: build`, as in the remote Git example, set `pull_policy: never` first. Otherwise Compose
  builds the new version again and does not start the tagged image.
- Tags are local names. `docker image inspect --format '{{.Id}}' opencodex:before-upgrade` prints the exact image,
  and you can use this ID in place of the tag.
- The tar commands use the default home paths. If you changed `CODEX_HOME`, back up and restore that path as well.

If the container then reports `Proxy ownership is unverified`, follow
[Restarts after an unclean exit](#restarts-after-an-unclean-exit).

### Restarts after an unclean exit

A container runs the proxy as PID 1 on every start. After an unclean exit (an OOM kill, a crash, a
node failure) the state volume can still hold `ocx.pid` and `runtime-port.json` naming PID 1, and
the next start has to decide whether that owner is gone. It recovers on its own when the record was
written by the same container in an earlier run, by an OpenCodex version that records where its
owner runs: a Kubernetes container restarted inside its pod while the node stays up, or the same
Docker or Podman container started again (`docker restart`, a restart policy, including after a
host reboot) when its writable layer has a random id, as with Docker's `overlay2` storage driver
and Podman. Docker's containerd image store numbers its layers instead, so a restart there refuses.

Every other case refuses with `Proxy ownership is unverified; startup refused`, because the old
owner could still be serving the same volume from another container: a replacement Kubernetes pod,
a recreated Compose container, a pod that comes back after a node reboot, another node, or a record
written by an older version (the first restart after an upgrade). Confirm that nothing else serves this state directory, then move
`runtime-port.json` and `ocx.pid` aside once and start again. Run a single writer per state
volume: a Kubernetes `Deployment` that shares a volume should use `strategy: Recreate` (or
`maxSurge: 0`) so the old pod stops before the new one starts. Do not share one state volume between
processes in one network namespace (host networking, sidecars, several WSL distros), between
sandboxes restored from one VM snapshot, or between machines with the same host name.

## Rollback

Inspect existing Serve mappings before changing them. `tailscale serve reset` removes every mapping
on the node; use a narrower supported removal command when unrelated mappings exist.

```bash
tailscale serve status
tailscale serve reset
ocx config set hub.managementIngress '{"enabled":false}'
ocx service restart
```

For a container rollback, use the commands in
[Upgrade and roll back the container](#upgrade-and-roll-back-the-container), and retain both named state volumes and their mappings. An older image
can still use `CODEX_HOME=/home/bun/.codex` when that directory remains mounted; do not revert
to an older Compose file that drops the Codex mount. Do not merge the homes or rerun token bootstrap.
For a service rollback, stop the branch service and repair the prior release against the same
`OPENCODEX_HOME`. Disabling management ingress or Serve does not require changing the data listener.

## Troubleshooting

- **Hub down:** `ocx connect status` still shows the saved connection. `ocx disconnect` can restore
  local state offline; it cannot revoke the remote key.
- **Stale catalog:** `ocx sync` keeps a validated last-known-good catalog only for transient hub
  failures. Authentication, schema, size, and protocol failures are hard errors and never fall back
  to local providers.
- **Rotated token or `.prev` recovery:** rerun `ocx connect rotate` with a pairing code or admin token.
  Do not edit or remove either token candidate before the recovery probe finishes.
- **Protocol mismatch:** upgrade the older side named by the `hub-too-new` or `hub-too-old` message.
  Negotiation fails before token, catalog, journal, or client-state writes.
- **Lost or burned pairing code:** run `ocx hub invite` again. Grants are one-use and repeated
  failures are rate-limited without revealing whether a code exists.
- **`ocx hub invite` says `No loopback browser origin is admitted for pairing`:** the hub admits no
  loopback browser origin, so an origin-bound grant could never match. Nothing was minted. Run the
  `ocx config set corsAllowOrigins` line the error prints, with the joining machine's proxy port.
  See [Inviting another machine](#inviting-another-machine).
- **`ocx hub invite` says `Minting a pairing code failed (origin-refused)`:** the running hub refused
  the browser origin the invite names. It admits only the `hub.managementPublicOrigin` and
  `corsAllowOrigins` it is running with, which can predate a recent `ocx config set`. Restart the hub
  (the error prints the restart command for this install) and invite again. `(rate-limited)` means
  the hub is limiting new codes (eight a minute, and a cap on unused ones); wait for earlier codes to
  be used or expire (five minutes), then invite again. `(rejected)` is any other refusal.
- **`ocx hub invite` says the advertised data origin would be this machine's own loopback:** the
  bind is loopback-only or a wildcard and `hub.dataPublicOrigin` is unset, so there is no address
  to advertise and nothing guesses a tailnet or LAN one. Nothing was minted. Set
  `hub.dataPublicOrigin`, or pass `--data-url` for this invite only.
- **The joining machine's exchange is refused and the code is spent:** the grant was bound to an
  origin that machine does not present. Re-read the `Bound browser origin:` line from the invite —
  it names the port the other machine must be running on, or offers admitting
  `http://localhost:10100` on the hub instead.
- **`ocx hub invite` refuses a `--management-url`:** on a hub that flag confirms
  `hub.managementPublicOrigin` rather than overriding it, because the grant is bound to the
  configured value. Change the config, or drop the flag.
- **`ocx claude` on the hub launches native Codex/Claude, or the hub refuses to write its own client
  configs:** `unauthenticatedLoopbackListener` is off. The skip message names the gate. Enable the
  listener and restart the proxy (`ocx service restart` on a service install).
- **`ocx claude` on the hub gets `404` from the listener:** the proxy is still the process that
  started before the listener's wires existed, or before the port changed. Restart it with
  `ocx service restart` — see [macOS service operations](#macos-service-operations).
- **`ocx service repair` printed `nothing to do` and the process did not bounce (macOS):** expected.
  A repair of a healthy job is deliberately a no-op. When you wanted a new process, run
  `ocx service restart`, which kickstarts the loaded job in place and reports
  `service restarted (launchctl kickstart -k …)`. Only if that fails is
  `launchctl kickstart -k gui/$(id -u)/com.opencodex.proxy` the manual fallback — the failure
  message names it.
- **`ocx service install` refuses `OPENCODEX_API_AUTH_TOKEN`:** that value is a management admin
  token. `unset OPENCODEX_API_AUTH_TOKEN` and rerun; the service provisions its own data-plane
  token. See [The data-plane token provisions itself](#the-data-plane-token-provisions-itself).
- **The hub crash-loops at boot and `ocx status` shows `admin-collision (file)`:** the
  `service-api-token` file holds the management token, so the hub fences its management API closed.
  Delete the file and run `ocx service repair` to provision a data-plane token. Unsetting the
  environment variable does not help here — the file is the source.
- **Plain HTTP refused:** pairing over non-loopback HTTP is refused outright, and there is no flag
  that opts out of it. Put the management origin behind HTTPS, or pair over loopback. Admin tokens
  are never sent over HTTP.
- **`403 origin_rejected` from `/v1/catalog` while `/readyz` returns `200`:** the data listener is
  bound to loopback behind a TLS frontend. See [Giving the data listener TLS](#giving-the-data-listener-tls).
- **Remote session ended:** sign in or pair again. Logout and expiry invalidate only the browser
  session, not a client data key.
- **Outstanding revocation after disconnect:** use the hub dashboard's **Route → API Keys**
  page. It is the sole post-disconnect revocation path.
### Usage from a connected client

`ocx usage` reads the connected hub with this client's enrolled data key. Human output identifies the hub source and client-key scope; `--json` returns the same scoped data. Range, surface, provider/model filters and custom `--since`/`--until` bounds remain available. Account breakdowns and other clients' records are not shared. An old or unavailable hub produces an explicit error instead of substituting local usage; upgrade the hub if it does not support this read.

The read-only data-plane endpoint is `GET /v1/usage`, using `x-opencodex-api-key` with a configured client key. Environment-wide and admin keys are refused. It accepts `range`, `surface`, `provider`, `model`, `since`, and `until`; unknown/repeated options and caller-selected key IDs are rejected. Oversized skipped rows retain the explicit incomplete-history warning.

Use `GET /v1/usage/windows` on the hub's data listener to read cached subscription quota for one upstream account. Send a configured client key in `x-opencodex-api-key` or `Authorization: Bearer`. Give the key exactly one allowed provider and leave its model allowlist empty. The route rejects other credentials with `401`, including the shared instance token and admin tokens. An eligible key gets `404 usage_windows_not_a_hub` on standalone and client installs.

If a provider reaches account selection and has multiple registered accounts, the hub returns `403 usage_windows_account_scope_required`. Disabled providers and accounts without a reading verified for the current OAuth credential yield an empty `windows` list. Kiro quota readings expire after ten minutes. After a restart, a cached reading without ownership evidence stays hidden until a verified reading is available. Each row gives the used percentage, its own limit status and the reset time in epoch milliseconds. Anthropic monthly extra usage has no reported reset time, so it is omitted.

The OpenAI provider can expose the sole registered ChatGPT pool account. Its labels are `ChatGPT Weekly`, `ChatGPT Monthly` and either `ChatGPT 5-hour` when the matching observation reports 18,000 seconds or `ChatGPT Short window` for other or unknown short durations. Remote Link serves `/v1/usage` and excludes `/v1/usage/windows`.

Client usage credentials are sent only over HTTPS or loopback HTTP. Both the request and response disable caching.

### Pairing this browser with a hub

Machine enrollment and browser authentication are separate. The pairing panel names the hub and displays an `ocx gui pair --origin` command for the exact origin currently open in your browser. Run that command on the hub, or send it to the hub operator and request a one-time pairing code. Paste that code into the panel; a data API key or admin token is not a pairing code.

While browser authentication is pending, the dashboard does not recommend restarting a healthy connected client. Completing pairing refreshes the dashboard data immediately, including a previously cached authentication failure. Session expiry returns to pairing; permission denial keeps its own access-settings guidance. Other failed refreshes may show the last received data with a stale-data notice and retry action.

If the code was exchanged but Remote Link validation is temporarily unavailable, keep the page open and use **Retry validation**. This checks the pending browser session without spending another pairing code. Cloudflare challenge responses also keep the session pending for retry. Pairing exchange and validation requests each time out after 10 seconds, including reading the response body, so the form becomes usable again. A validation timeout keeps the installed session pending for **Retry validation**; an exchange response arriving after its timeout cannot install credentials. If the hub definitively rejects the session with HTTP 401 or 403, the dashboard restores the previous browser session only while the handoff still owns the current session state and no newer login, logout, or target change has superseded it; ask the hub operator for a fresh code for this browser origin. A pairing exchange captures the current session and target revision before sending the code; delayed responses cannot replace a session after that revision changes. Automatic discovery bootstrap and background recovery follow the same rule, including switching targets away and back; neither overrides logout. Pending and completed logout suppress automatic recovery until a new explicit login or target change. A recovery timeout reports an unavailable session only if its request is still current, uncancelled, and without credentials; late bootstrap results are discarded.

If an auxiliary listener cannot bind, startup names `unauthenticatedLoopbackListener` or `hub.managementIngress` and the actual address. Correct that listener or free its address; changing only the public proxy port does not repair a fixed auxiliary port. Malformed hand-edited listener blocks warn and remain disabled while unrelated settings are preserved.

## Return a hub to standalone

Run `ocx hub disable [--json]` on the hub to remove `hub`, `unauthenticatedLoopbackListener`, `runtimeRole` and `hostname` together in one validated write. Provider settings, the port and saved API keys are retained. A client or standalone configuration is refused without changes.

Keys do not carry a verified enrollment origin and names are editable. To revoke client keys, first inspect IDs with `ocx access key list --json`, then explicitly select each ID:

```sh
ocx hub disable --revoke-clients --client-key <client-key-id> --json
```

Repeat `--client-key` for several clients. With saved keys present, `--revoke-clients` without selected IDs refuses before changing settings. Unknown IDs also refuse. Only selected keys and their pending rotations are removed; output contains safe metadata rather than secrets. The command prints the restart step for the detected supervisor; it does not restart the proxy. Review `tailscale serve status` and other external frontends for mappings to old hub ports. Persisted settings and revocation apply to the running proxy after restart; Remote Link records and tunnels remain unchanged.
