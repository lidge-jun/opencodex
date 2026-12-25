# Credential helper for custom providers (#9970)

Not built yet. I read the code at `fbf1827ee`.

Some gateways only take Bearer tokens that last a few minutes. Today you have to restart OpenCodex to pick up a new one or run a second proxy that adds it. #9970 wants us to run a local command that prints a token.

## Config

```json
{
  "credentialHelpers": {
    "example": {
      "command": ["/usr/local/bin/example-identity", "print-token"],
      "origin": "https://gateway.example.com",
      "ttlSeconds": 600,
      "timeoutMs": 5000,
      "env": ["EXAMPLE_PROFILE"]
    }
  }
}
```

`example` is the provider name. The provider itself stays a normal `authMode: "key"` row with no `apiKey`. If it does have a key, a key pool or OAuth, that wins and we warn that the helper is ignored.

This is for custom `openai-chat` and `openai-responses` providers that take a Bearer token. You can't set it from the dashboard, on purpose.

## Why not a field on the provider

The triage comment has it as a provider field that every route strips. That's the management routes, `ocx config set`, `ocx config import`, presets and link sync, plus whatever we add next year. Miss one and it can set a command we'll run.

All of those save through `persistConfigUnlocked`, which already reads the old file before it writes. So we can copy `credentialHelpers` from the old file there and ignore whatever the caller passed. Telemetry consent does nearly the same thing in `carryPersistedTelemetry`.

I patched that in and tried it. `saveConfig`, the live save and `mutatePersistedConfig` could no longer add or change the block. It also helps with hand edits. On `dev`, if you edit the block while the proxy is running, the next dashboard save wipes it. With the patch it stays. First-time creation still let the block through, because `initializePersistedConfigIfMissing` writes the file itself. That one has to drop it separately.

There's still a tiny gap. If you save the file between our read and our write, your edit is lost. We can read the block again right before writing to make that less likely, but an editor doesn't take our lock so we can't rule it out. The docs should say to stop the proxy first if you want to be sure.

We still want a real error when someone tries, otherwise the value just disappears. So the provider routes return 400, `ocx config set` refuses and `ocx config import` skips the block with a warning. `GET /api/config` only says a helper exists, not what it runs.

When we need a token we read the command from the file, not from the config in memory.

I also looked at a separate file. It works, but then there are two files to back up and move.

## Running it

No shell, absolute path and stdin closed. On Windows that means `.exe` only, since `.cmd` and `.bat` need a shell. The helper gets `baseScopedEnv()`, `USER`, `LOGNAME` and anything listed in `env`. Nothing from the request goes in.

It gets 5 seconds by default and 30 at most. We read up to 16 KiB of stdout and throw stderr away. The output is either one line with the token or JSON with an expiry:

```json
{ "token": "...", "expiresAt": "2026-12-22T10:00:00Z" }
```

With plain output `ttlSeconds` is required. With JSON we use `expiresAt`. If the token isn't a valid Bearer token or has already expired, that's an error.

Two things bit me here:

- Killing just the helper on timeout isn't enough. Mine had started a child that kept the pipe open, so a 1 second timeout took 6. Killing the process group fixed it. Windows would need `killWindowsProcessTreeAsync`, which I haven't tried.
- We have to wait for the process to exit, not for stdout to close. A helper that leaves something running in the background would otherwise always time out. Once it exits we kill whatever is left in its group, on success too. That worked on macOS.

## Keeping the token

In memory only. We refresh when there's under a minute left (under 20% for short TTLs). If a refresh is already running, other requests wait for it. If it fails they all get that error and we don't try again for 10 seconds.

Check the provider's base URL against `origin` (https unless it's loopback). A plugin can change the URL and headers after that check. Compare the final URL's origin with the configured one after `rewriteUpstream`, just before each send. A path change is fine. If the scheme, host or port changes, fail before sending anything, even on a retry. Handle redirects manually and apply the same check to each hop. A sidecar on another origin can't receive the token. Plugins still see the headers, so they have to be trusted.

My first try was to put the token on the provider like OAuth does. That fails, because `providerApiKeySelectionIsCurrent` looks the key up again before sending and doesn't find it. What worked was letting `routedProviderConfig` fall back to the cached token when there's no key. With that, chat completions, Responses and Messages all picked up a new token without a restart. I put the tokens in memory by hand for this, so a real helper hasn't been through it yet.

Whoever sends the request has to wait for a token first: Responses, native Chat, compaction, embeddings, images, model discovery and the provider test. If pacing holds a request past the token's lifetime, it has to wait for a new one again.

Two checks turn away a provider with no key before anyone has fetched a token: `crossProviderRedirectTarget` for blocked-model redirects and `selectImagesProvider` for images. Both should treat a provider with a helper as usable.

One annoying part is that reasoning replay, learned reasoning support and quota reports all hash the key to tell accounts apart. With a new token every few minutes they'd think it's a new account every time. So we hash the provider name, origin and command instead. The token doesn't tell us which login it came from, so if you switch logins the old state sticks around until you change the command. I've only read that code, not run it.

## 401s

If we get a 401 before anything has gone to the client, refresh once and send once more, like OAuth does today. If the helper prints the same token again, just return the 401. Once a stream has started we never resend, we only drop the token so the next request gets a new one.

Two edge cases: a late 401 for an old token shouldn't throw away the new one. And a gateway that always says 401 shouldn't make us start a process per request, so at most one of these refreshes every 30 seconds.

Native Chat and compaction have their own send loops, so they need this too.

## Logs

We never log what the helper printed, even when it fails. The error has the provider, what went wrong and the exit code, something like:

`Credential helper for provider "example" exited with code 1. Run it in a terminal to sign in, then retry.`

Include cached tokens in `configured-credentials.ts` even before the first send. Call `outboundCredentials().remember(headers)` with the final headers before each fetch. That includes both image paths in `images.ts` (the regular provider and CCA), model discovery and the provider test.

Recording a token doesn't stop the image relay from copying it back to the client. On both paths, run upstream error text through `guardBareCopy` before returning it. If it gets redacted or we can't safely decode the body, return a generic error with the upstream status. Drop any headers that describe the old body. Leave successful images alone.

Keep old tokens in the registry after refresh. A late response can still contain one. That costs us diagnostics on a long-running proxy. Once the strict tier loses a value (4,096 entries or 1 MiB by default), bare upstream errors stay redacted and diagnostic fields that need a complete registry stay unavailable until restart. Don't clear the registry on rotation.

Test a same-origin rewrite and a cross-origin rewrite or redirect with a second server that should see no requests. On both image paths check a successful image, an error echoing the previous token after refresh and an unrelated error before and after forcing eviction with a small registry.

`ocx config export` will still show the command, so the docs should say not to put secrets in it.

## Order

Three PRs: the config block and a test for every way of writing it, then the runner and cache with real processes on all three platforms, then the senders, the 401 retry and docs. Nothing runs a command until the third.
