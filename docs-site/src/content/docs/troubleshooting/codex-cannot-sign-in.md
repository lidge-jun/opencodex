---
title: Codex Cannot Sign In or Load
description: What to do when Codex fails at sign-in or every request errors after opencodex was applied, and how to hand Codex back to its own account without starting the proxy.
---

If Codex stops at a sign-in screen, reports that it cannot load sign-in
requirements, or fails every model request after you set up opencodex, the most
likely cause is that Codex is still pointed at the opencodex proxy while the
proxy is not running. This was reported as
[#5261](https://github.com/lidge-jun/opencodex/issues/5261).

## Why this happens

On the default loopback setup, opencodex does not give Codex a separate
provider. It points Codex's own built-in `openai` provider at the proxy, by
writing a root override into `$CODEX_HOME/config.toml` (`%USERPROFILE%\.codex`
on Windows):

```toml
model_catalog_json = "/absolute/path/to/opencodex-catalog.json"
# Auto-injected by opencodex (undo: ocx restore)
openai_base_url = "http://127.0.0.1:10100/v1"
# Auto-injected by opencodex (undo: ocx restore)
experimental_realtime_ws_base_url = "http://127.0.0.1:10100/v1"
```

Those lines are on disk, so they survive a reboot. If the proxy is not running
when Codex starts, that address answers nothing, and Codex has no second
endpoint to fall back to. The screen you get says nothing about opencodex,
which is why the state is easy to misread as a Codex problem.

The proxy can be absent for ordinary reasons. Applying the Codex integration
does not install a background service — that is a separate `ocx service install`
step — so after a restart there may be nothing to bring the proxy back. A
registered Windows scheduled task starts at logon rather than at boot, and it
can also be disabled, fail to launch, or lose the port to another process.

## Get Codex working again

Pick whichever outcome you want. Both are safe to run while the proxy is down.

**Hand Codex back to its own account and endpoints:**

```bash
ocx restore
```

This removes the injected routing, the realtime override and the opencodex
catalog pointer, and needs no running proxy, no dashboard session and no
network. Codex signs in and runs normally afterwards. When you want opencodex
back, `ocx restore back` re-points Codex at the proxy.

**Or bring the proxy back instead:**

In one terminal, start the foreground proxy and leave that terminal open:

```bash
ocx start
```

In a second terminal, confirm that `ocx ready --json` reports `ready: true` before installing the service. Then repeat the checks to verify the resulting service:

```bash
ocx ready --json
ocx status --json
ocx service install   # keep it running across restarts
ocx ready --json
ocx status --json
ocx service status --json
```

An explicit service install stops the tracked foreground proxy before starting the managed service, so the first terminal may exit during installation. It refuses installation if that cleanup cannot be completed safely, then checks that an OpenCodex runtime answers on the installed service port. The pre-install readiness check only verifies the foreground proxy; use the post-install readiness, proxy status and service status together to check the handover.

`ocx status` reports whether the proxy is answering and whether Codex is
currently routed through it. `ocx doctor` explains the same state in more
detail and names the repair it recommends.

## If ocx is not available

You can undo the routing by hand. Open `$CODEX_HOME/config.toml` and delete
three things: the `openai_base_url` line, the
`experimental_realtime_ws_base_url` line, and any `model_catalog_json` line
ending in `opencodex-catalog.json`. Remove the
`# Auto-injected by opencodex` comment sitting directly above each of the first
two along with them.

Go by the key name, not by the comment. opencodex uses the same ownership
comment above other keys it manages, such as an injected
`developer_instructions`, and deleting those will not help you sign in while
costing you configuration you may want back.

Repeated standalone ownership comments do not change TOML values or routing.
Provider-table reinjection and removal consume the exact bare marker or its
`(undo: ocx restore)` form immediately above `[model_providers.opencodex]`.
Marker text inside another user comment or a multiline string is preserved;
existing comments separated from the table are not claimed by that transform.
Root routing ownership uses an exact adjacent marker at a structural root
assignment. A matching injected value recorded in the journal also proves
ownership after a Codex app rewrite drops comments. Quoting the marker in a
user comment or a multiline string does not prove ownership. Managed
`web_search` replacements record the complete original assignment, including
multiline values, so switching it back on or fallback restore can put it back.
Removal and capture validate complete assignments without converting a valid
64-bit integer into a JavaScript number. Value-based ownership still requires
successful value decoding; invalid or incomplete assignments are refused.
Fallback removal compacts document
blank lines outside multiline values, preserving blank lines within those values.

Delete the `model_catalog_json` line **with** the routing, not on its own. A
`model_catalog_json` that names a file which no longer exists makes Codex fail
to load its configuration at all, which looks like the same lockout for a
different reason.

## Accounts that would not add or display

Failures adding accounts to the pool, or added accounts not appearing, are a
separate matter from the lockout above, even when they happen in the same
session. The account pool is served by the proxy's management API, so both the
`ocx account login openai` flow and the dashboard list need a running proxy
before anything else can work. The browser sign-in also returns to
`http://localhost:1455/auth/callback`, a fixed address that cannot move to
another port. If something else holds port 1455, or a browser cannot be
launched, use the device flow instead:

```bash
ocx account login openai --device
```

A valid native API-key login in `$CODEX_HOME/auth.json` (`"auth_mode": "apikey"`
as written by Codex CLI, `"api_key"`, or omitted `auth_mode`, with nullish
`tokens` and a non-blank `OPENAI_API_KEY`) has no ChatGPT identity to collide
with, so it does not block Pool OAuth collision checks or Pool-only pause and
resume. A valid ChatGPT login continues to participate in collision checks and
linked pause/resume normally, while unreadable or malformed auth files and
envelopes that lack both `tokens.access_token` and a valid API-key-only shape
(such as `"chatgpt"` without an `access_token`) fail closed with a retryable
refusal.

After OAuth completes, account warmup normally probes `gpt-5.6-luna` first and
retries with `gpt-5.5` and then `gpt-6-luna` on HTTP `400` or `404` responses
(for example, model-provisioning rejections on workspaces that have retired 5.x
models). Authentication failures (`401`/`403`), rate limits (`429`), and request
timeouts stop fallback immediately rather than retrying other models. When the
authenticated usage lookup confirms an exhausted quota, login instead saves the
account as **Validation pending** without sending a warmup model request,
leaving it unavailable for routing until validated (see
[Codex account warmup](/guides/codex-integration/#codex-account-warmup)).

See [Codex Integration](/guides/codex-integration/) for what the injection
writes and how routing is chosen.

### Native login is busy or unreadable

This pool-registration error can occur after browser or device authorization succeeds. The proxy checks the native main login before saving the new pool entry. A temporary native-login claim, an unreadable file, or inconsistent identity evidence stops registration; it does not delete existing accounts.

The pool collision check permits a retained ID token naming an earlier workspace only when both tokens agree on ChatGPT user ID, subject and email, and the current access-token workspace agrees with the explicit login-file account ID. It requires a nonblank current access-token plan and checks duplicates against that current workspace and plan without rewriting the native login. Missing plan or user evidence and conflicting identity claims remain refusals. Do not delete `auth.json` to clear this message. An updated proxy must be running for a login-validation fix to take effect; reloading the dashboard alone cannot update backend code.

## OAuth refresh capacity reached

If a Responses request reports `OAuth token refresh capacity reached`, wait at
least one second before retrying. The proxy limits pending OAuth refresh work
to 256 consumers per process, including requests waiting on the same refresh.
A disconnected request keeps its refresh reservation until that work settles;
requests using fresh cached credentials can still proceed.

Before a response starts, this temporary refusal returns HTTP 503 with
`Retry-After: 1`. A stream that has already started instead ends with a server
error. Capacity refusal does not mark the account as needing reauthentication,
so signing in again is unnecessary for this error. A refresh that never settles
can continue occupying capacity; the limit does not impose a refresh deadline.

`OAuth token refresh owner became stale` with HTTP 503 and `Retry-After: 1` is the
same kind of temporary refusal: another request or process took over the refresh
for this account. Retry shortly; you do not need to sign in again. If the same
message comes with HTTP 401 and does not go away, sign in to that account again.

## A listed model is unavailable

A model in the picker is not a grant for every account in the pool. For a registered ungated native model, when an account returns the exact unsupported-model refusal, automatic routing remembers that account/model pair and prefers another usable account on later requests. This also covers newly configured and discovered native models; an absent roster entry alone does not deny them. Explicit account selections remain authoritative, and no alternative can serve the request when every usable account lacks that model or has exhausted its quota.

Automatic Pool selection stops before another generation send when its selected account still has a remembered exact model refusal and no usable alternative was selected. The response explains the refusal. Cached refusals expire after six hours. A later confirmed model grant, successful call or replaced stored-pool credential also permits selection again. A confirmed physical main-login change clears the previous login’s refusal evidence. An explicit account selection can attempt the account immediately.

Check the failed request's account and error in **Usage & Logs**. As an immediate workaround, pause the refusing account in **Accounts & Quotas**, or select an account that has served that model and still has quota. Pausing preserves its login and does not cancel already-sent requests. Overload and timeout errors are separate failures; signing in again does not resolve them.
