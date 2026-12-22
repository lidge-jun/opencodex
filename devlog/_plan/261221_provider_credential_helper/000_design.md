# 000: Credential helper for custom providers (#9970), design

Status: proposed. Nothing is implemented. Base: `fbf1827ee`.

## Problem

Some OpenAI-compatible gateways only accept Bearer tokens that live for minutes. OpenCodex reads a custom provider's key from the config, the environment or the OS keychain, so a renewed token needs a restart or a second local proxy. #9970 asks for a trusted local command that prints a fresh token.

The 2026-12-22 triage on #9970 set the minimum: a hand-edited `config.json` is the only way to configure it, bounded execution without a shell, single-flight refresh, a 401 that never replays a started stream and redaction.

## Proposal in short

- A top-level `credentialHelpers` block, not a field on the provider row.
- One guard in `persistConfigUnlocked` keeps that block as it is on disk, so no save path can add, change or drop it.
- Each helper names the origin its token may go to.
- Requests await a token first. The existing synchronous key lookup then reads it from memory.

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

The key is the provider name. The provider row stays an ordinary `authMode: "key"` row without an `apiKey`.

## 1. Who may set it

`POST`, `PUT` and `PATCH /api/providers`, `ocx config set` and `import`, presets and link sync all write provider rows. With a field on the row, each of them needs its own strip and so does every writer added later.

They already meet in one place. `saveConfig`, `saveConfigPreservingClaudeCode` and `mutatePersistedConfig` all write through `persistConfigUnlocked`, which reads the raw file just before replacing it. Telemetry consent is already file-owned in a similar way (`carryPersistedTelemetry`). The guard copies the raw on-disk `credentialHelpers` into the outgoing config or removes the key when the file has none.

A throwaway probe against a temporary home:

| Write | `dev` | With the guard |
|---|---|---|
| `saveConfig` adds a block | written | dropped |
| `saveConfig` replaces a hand-written block | replaced | hand-written block kept |
| `saveConfig` from a snapshot without it | erased | kept |
| live save adds a block | written | dropped |
| hand edit while running, then an unrelated live save | erased | kept |
| `mutatePersistedConfig` adds a block | written | dropped |
| first config creation adds a block | written | **still written** |

`initializePersistedConfigIfMissing` publishes the file itself, so it needs its own delete, as telemetry has there.

On top of the guard:

- The runtime reads the block from the file when it needs a token, never from the live config object. A value placed in memory does nothing.
- `ocx config set` and `unset` refuse `credentialHelpers`. `ocx config import` ignores it with a warning. Provider routes answer 400 to a `credentialHelper` or `credentialHelpers` field. Without these the guard would drop the value without telling anyone.
- `GET /api/config` never returns the command, its arguments or the origin. The row gets `hasCredentialHelper: true` so the dashboard doesn't report a missing key.
- A malformed entry disables that helper with a warning. It never resets the rest of the config.

Not covered: a process running as the user can edit `config.json`. It can already run commands as that user.

### Where the token may go

A helper mints tokens for one gateway, so its entry says which one. The token is used only when the effective base URL has the helper's `origin`. That is checked before the helper runs and again at the key lookup. A mismatch fails the request and names both origins.

`origin` must be `https`. `http` is allowed for loopback when no proxy applies to the request.

A row that also has `apiKey`, `apiKeyPool`, OAuth or forward auth keeps its current behavior. The helper is ignored with a warning.

## 2. Running the command

| Limit | Value |
|---|---|
| Command | argv array, no shell, absolute path to a regular file |
| Windows | `.exe` only. `.cmd` and `.bat` need a shell, so they are refused |
| Input | stdin closed, nothing from the request in argv or the environment |
| Environment | `baseScopedEnv()` plus `USER`, `LOGNAME` and the variables named in `env` |
| Time | 5 s by default, 30 s at most |
| Output | 16 KiB of stdout. stderr is discarded |
| Token | exit 0 and one line of RFC 9110 `token68` characters |
| Lifetime | `ttlSeconds`, required, 30 s to 24 h |

`token68` also keeps a printed value from being read as a `$ENV`, `keychain:` or `gcp-sa:` reference later on.

Two details came out of a probe on macOS:

- The timeout has to kill the process group. With a 1 s limit and a helper that had started a 6 s child, killing only the helper returned after 6.1 s. Killing the group returned after 1.0 s. Windows would use `killWindowsProcessTreeAsync`.
- Completion has to follow the process exit, not the closing of stdout. A helper that printed its token and left a child running finished in 6 ms on exit and hit the 3 s limit on close.

## 3. Cache and refresh

Tokens live in a process-local map keyed by provider, with a generation number. They are never written to disk.

- A token is renewed once less than 60 s or 20% of its lifetime is left, whichever is smaller.
- One run per provider. Concurrent requests join it. A client that disconnects stops waiting and leaves the run alone.
- A failure is shared by everyone waiting and held for 10 s, so a broken helper can't become a process storm.
- A changed or removed entry takes effect at the next refresh. A restart applies it at once.

### Getting the token into a request

Putting the token into the routed provider, as OAuth does, doesn't work for `authMode: "key"`. `providerApiKeySelectionIsCurrent` derives the key from config again before each send and rejects a key it can't find there. The probe got `false`.

Instead each sender awaits `ensureHelperToken(name, provider)` and `routedProviderConfig`, which already has the provider name, falls back to the cached token when the row has no key. The other `resolveProviderApiKey` callers don't change: a helper provider simply has no static key there.

A prototype of that fallback, with the token placed in memory by hand and a local gateway that accepts one token at a time:

| Case | `/v1/chat/completions` | `/v1/responses` | `/v1/messages` |
|---|---|---|---|
| valid token | 200 | 200 | 200 |
| token rotated, no restart | 200, new token sent | 200, new token sent | 200, new token sent |
| gateway rejects the token | 401, one send | 401, one send | 401, one send |
| no token | 400, nothing sent | 400, nothing sent | 400, nothing sent |

Senders that need the await: Responses (`request-transport.ts`), native Chat, compaction, embeddings, model discovery (`resolveModelsAuthToken`) and the provider test route. A request held by pacing past the token's lifetime has to await again before it sends.

### Identity must not follow the token

Several features hash the key to recognize an account: reasoning replay (`routeReasoningReplayIdentity`), learned reasoning support (`reasoning-metadata.ts`) and quota reports. From reading the code, each refresh would look like a new account and drop that state every few minutes. Helper providers should hash the provider name, origin and command instead.

The cost is that OpenCodex won't notice the helper switching to another login.

## 4. When the gateway answers 401

Same contract as the OAuth replay in `adapter-dispatch.ts` and `passthrough-dispatch.ts`:

- Only a 401 response status, before anything reached the client. A 403 or an error inside a started stream never triggers it.
- The cached token is dropped only if it is still the one that was rejected, so a late 401 can't discard a newer token.
- One refresh and one replay per request, inside the existing send budget. If the helper prints the same token again, the 401 is returned without a replay.
- At most one 401-triggered run per provider every 30 s, so a gateway that always answers 401 can't start a process for every request.
- Native Chat and compaction have their own send loops, so each needs the same rule.
- A 401 inside a started stream drops the token for the next request and replays nothing.

## 5. Redaction and errors

- Helper output never reaches a log, a usage record or an error, on success or failure.
- Tokens that were sent are already recorded by `outbound-credential-registry.ts`. `configured-credentials.ts` reads `config.json` and the auth store, so a cached token that hasn't been sent yet has to be added there.
- Errors carry the provider, a code and the exit code: `helper_not_found`, `helper_timeout`, `helper_failed`, `helper_output_invalid`, `helper_origin_mismatch`. For example: `Credential helper for provider "example" exited with code 1. Run it in a terminal to sign in, then retry.`
- `ocx config export` still contains the command. The docs should say to keep secrets out of its arguments.

## Options considered

| Option | Why not |
|---|---|
| `credentialHelper` on the provider row, stripped by every writer | Safe only while every current and future writer remembers to strip it |
| A separate `credential-helpers.json` | Also has no writers, but adds a second file to back up, move and document |
| `apiKey: "helper:<name>"` | Any writer of `apiKey` could set it. Every key reader would have to know the prefix |
| A background refresh timer | Runs the command while nobody is using the provider |

## Out of scope for the first version

Built-in providers, adapters other than `openai-chat` and `openai-responses`, image requests, key pools, custom header names, JSON output with an explicit expiry and any dashboard editing. #9970 says a printed token with a TTL covers the basic case.

## Slices

1. Ownership: schema, the save guard, the first-creation delete, the refusals and a test per write path. Nothing runs yet.
2. Runner and cache: limits, single flight and failure hold, tested with real child processes on macOS, Linux and Windows. No callers yet.
3. Wiring: the senders above, the 401 replay, stable identity, redaction and docs.

## Acceptance

- Every write path in section 1 leaves the on-disk block unchanged, including link sync and a dashboard save during a hand edit.
- Three simultaneous requests after expiry cause one helper run and all three use the new token.
- A changed `baseUrl` or a redirect to another origin never receives the token.
- A 401 before the stream causes one replay. A failure after the first streamed byte causes none.
- A gateway that echoes the token in an error body leaves no trace of it in the response, request log or usage record.
- Timeout, oversized output, a leftover child, a missing binary and a non-zero exit each return their own error within the limit.

## Decisions requested

1. A top-level file-owned block instead of a row field (recommended).
2. One replay on a pre-stream 401 (recommended). The alternative is to drop the token and return the 401.
3. A stable identity across refreshes (recommended). The alternative is a new one with every token.
4. The first-version scope above.

## What the probes did not cover

They ran on macOS with Bun 1.4.4, not the pinned 1.5.0. No helper process was connected to a live request. Windows process handling, the 401 replay and the identity change have not been run.
