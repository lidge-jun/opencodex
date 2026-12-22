# Model feed design

Status: proposal. Nothing here is implemented.

## Goal

A user can use a newly released model without updating OpenCodex. The owner can later publish its limits, prices, reasoning levels and request rules without an app release.

There are two layers.

1. A model that a provider already lists appears and works with safe defaults.
2. The owner publishes a small signed data file, the model feed. It fills in or corrects details for every install.

The feed never makes a model appear. It only describes models that a provider lists or that the user configured. A provider with a fixed model list (`liveModels: false`) therefore still needs a config entry or an app release to gain a model.

## What happens today

Measured on `c7e7e8587` with empty homes.

| Question | `claude-opus-5-9` | `gpt-6.4` |
| --- | --- | --- |
| Price | none | none |
| Limits, input types and reasoning levels by inference | none | none |
| Highest effort sent | not measured | `max` is kept |
| Forced tool choice | sent, although Opus 5.5 refuses it | not applicable |
| Sidecar request with thinking off | sends `thinking: disabled`, although Opus 5.5 refuses it | not applicable |
| Adaptive thinking and sampling limits | correct, because the rules cover Opus 4.7 and later | not applicable |

If Opus 5.9 keeps the Opus 5.5 rules, two kinds of request would fail on release day until an update. That is the gap the feed closes.

## File format

One file, `model-feed.json`, holds the payload and its signature, so a download can never pair a new payload with an old signature.

```json
{
  "schema": "ocx.model-feed.envelope/1",
  "payload": "<base64 of the exact payload bytes>",
  "signature": "<base64 minisign signature box>"
}
```

The payload has two lists. They are separate so that an old client which must ignore a model row, because it does not know one of its rules, still gets the price.

```json
{
  "schema": "ocx.model-feed/1",
  "revision": 42,
  "issuedAt": "2027-02-10T09:00:00Z",
  "models": [
    {
      "vendor": "anthropic",
      "id": "claude-opus-5-9",
      "aliases": ["claude-opus-5-9-20270210"],
      "successorOf": "claude-opus-5-6",
      "contextWindow": 1000000,
      "maxOutputTokens": 128000,
      "inputModalities": ["text", "image"],
      "reasoningEfforts": ["low", "medium", "high", "xhigh", "max"],
      "defaultReasoningEffort": "high",
      "requestRules": {
        "thinking": "adaptive-only",
        "thinkingOff": "unsupported",
        "forcedToolChoice": "refused",
        "sampling": "refused"
      },
      "source": "vendor-docs",
      "verifiedAt": "2027-02-10"
    },
    {
      "vendor": "openai",
      "id": "gpt-6.4",
      "successorOf": "gpt-6.3-astra",
      "contextWindow": 500000,
      "maxInputTokens": 872000,
      "inputModalities": ["text", "image"],
      "reasoningEfforts": ["low", "medium", "high", "xhigh", "max"],
      "defaultReasoningEffort": "medium",
      "source": "vendor-api",
      "verifiedAt": "2027-02-10"
    }
  ],
  "prices": [
    {
      "vendor": "anthropic",
      "id": "claude-opus-5-9",
      "usdPerMillion": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 },
      "effectiveFrom": "2027-02-10",
      "source": "vendor-docs",
      "verifiedAt": "2027-02-10"
    }
  ]
}
```

All values above are invented for the example. `gpt-6.4` has no price row on purpose. Its price would come from models.dev or OpenRouter until the owner publishes one.

### Field rules

- Fields are optional except `vendor`, `id`, `source` and `verifiedAt`. A missing field means the next authority answers.
- `source` is one of `vendor-docs`, `vendor-api`, `vendor-announcement` or `measured`. The source link lives in the repository's authoring file and is removed when the feed is built, because the feed carries no URLs.
- `aliases` lists exact extra spellings, such as a dated id. The client never guesses that a dated id equals its base model.
- `successorOf` is information only. The drafting command uses it to prefill a row. The client never follows a chain of successors.
- The format has no field for a URL, header, credential, code or prompt text. An unknown field makes the client ignore that row.

### Request rules

A rule has a name and one value from a fixed list. Both values are needed, because the feed must also be able to lift a restriction that the built-in version rule assumes wrongly.

| Rule | Values | Existing code it controls |
| --- | --- | --- |
| `thinking` | `adaptive-only`, `budget-only`, `both` | `usesAdaptiveThinking` |
| `thinkingOff` | `disabled`, `between-tools`, `unsupported` | `supportsExplicitThinkingDisable`, `usesBetweenToolsFloor`, `sidecarThinkingOff` |
| `forcedToolChoice` | `accepted`, `refused` | `rejectsForcedToolChoice` |
| `sampling` | `accepted`, `one-of`, `refused` | `rejectsSamplingParameters`, `rejectsCombinedSampling` |

An unknown rule name or value makes the client ignore that row and keep the rest of the feed.

## Authority

The first source that has an answer wins. Each field is decided separately.

| Order | Limits, input types, reasoning levels | Request rules | Prices |
| --- | --- | --- | --- |
| 1 | User setting | User setting, where one exists | User price |
| 2 | Live provider report for that account | Feed | Feed or built-in verified price, whichever was verified later |
| 3 | Feed | Built-in version rules | Other built-in prices |
| 4 | Built-in data | | models.dev |
| 5 | Inference | | OpenRouter |

### Where this order conflicts with today's code

1. **Live limits do not simply win today.** `clampObservedModelLimits` takes the lower of the live and built-in limit. Built-in OpenAI models ignore live limits completely, because the live row for GPT-6.1 Sol says 272,000 while OpenAI's published default is 500,000. Letting live values win everywhere would undo that correction. The proposal is to keep both behaviors and let the feed replace the built-in number inside them. The feed can then correct a built-in limit, but it cannot raise a limit above what a provider reports for an account.
2. **One vendor price cannot override every provider.** Built-in prices are stored per provider, and a reseller, Cursor or a subscription plan can charge differently from the vendor. A feed price therefore applies directly only to the vendor's own provider. For other providers it is used where the vendor's built-in price is used today, after their own price and before models.dev.
3. **An app update can be newer than the feed.** If the feed always won, an old feed row would hide a price corrected in a later release. The later `verifiedAt` wins, and the feed wins a tie.
4. **Costs are calculated when they are displayed.** A changed price would rewrite the cost of past usage. `effectiveFrom` keeps earlier requests on the earlier price. The price lookup is cached by provider and model only, so this needs the request time in that lookup.
5. **Long-context and Fast surcharges stay in the app.** A feed price replaces only the base price. A new model with its own surcharge is underestimated until the format gains a field for it.
6. **Providers that refuse online prices** (`skipOnlineCatalog`) also ignore feed prices.

Two limits come from Codex itself. A native GPT model needs a base prompt in its catalog row, and the feed carries no prompt text. The row therefore comes from the account's live model list, or from the Sol template for a configured model, and the feed only adjusts its numbers and effort levels.

## Client behavior

- **Reading.** Request code reads an in-memory snapshot synchronously. It never waits for a download or a file. `src/router.ts`, `src/server/lifecycle.ts` and `src/server/responses/core.ts` must not import the downloader. The import graph test gains that rule.
- **Storage.** The last good envelope is kept in the OpenCodex home and verified again when it is loaded.
- **Refresh.** It runs with the existing catalog refresh, at most once an hour, and uses `If-None-Match`. A failure keeps the last good copy and is recorded.
- **Installs that do not manage Codex.** The refresh currently stops early for them. The feed and OpenCodex's own model list are refreshed before that point. `CODEX_HOME` is still written only with opt-in.
- **Linked machines.** A child asks only its Home, through a read-only route that returns the same envelope. The child verifies the signature itself, so a Home cannot alter the feed. If the Home is too old to have the route, the child keeps what it has.
- **Hand-picked lists.** The feed never changes `selectedModels` or `disabledModels`. The `admit` policy remains the opt-in.
- **Setting.** `modelFeed.enabled: false` stops downloads and ignores the stored copy.
- **Status.** `ocx status` and the dashboard show revision, issue date, last successful check, last error, number of ignored rows, and whether the copy is stale. A copy is stale after seven days without a successful check. Stale data stays in use.
- **No network.** With no stored copy, every lookup falls through to today's behavior.

## Safety

| Risk | Handling |
| --- | --- |
| Altered file or untrusted mirror | Minisign signature checked against a key built into the app |
| Feed key used to sign an installer | Separate key, and the updater does not trust it |
| Another signed file passed off as a feed | The signed comment must name the feed schema and the same revision |
| Old feed replayed | The revision can only rise. The same revision with different bytes is refused. The app also carries a minimum revision for new installs |
| Server withholds updates | Cannot be prevented by a signature. The stale state makes it visible |
| Oversized or hostile file | 1 MiB payload, 2,000 rows per list, 128 characters per id, 16 aliases per row, fixed number ranges, strict UTF-8 |
| Two rows claim the same model | Both rows are ignored for that model |
| Mistaken or malicious signed data | Worst case is a wrong price, limit or request shape. The format cannot change a destination, credential, prompt or model selection |
| Lost or stolen feed key | The app accepts two built-in keys so a replacement can ship ahead of time. Removing a key needs an app release |

The user can always override a wrong value with their own setting or turn the feed off.

## Owner workflow

1. `bun run model-feed:draft claude-opus-5-9` reads vendor and public listings and writes one authoring file with a source link for each value. Values it could not confirm are left out and listed.
2. The owner edits the file and opens a pull request. The validator runs in the normal checks. It rejects unknown rules, duplicates, missing sources and values that disagree with the bundled data without a stated reason.
3. After merging, the owner starts one manual workflow. It builds the payload, raises the revision, signs it and publishes it. There is no trigger on `dev`.

The proposed location is one asset on a fixed GitHub release named `model-feed`, marked so that it never becomes the latest release. The docs deployment and the desktop updater both read the latest release, so the publishing change must prove that they still see the app release.

## Pull requests

| Step | Content | Needs |
| --- | --- | --- |
| 1 | Format, parser, limits and validator. No callers | |
| 2 | Signature check, storage, refresh, setting and status, tested with a throwaway key made inside the test | 1 |
| 3 | Own model list refresh for installs that do not manage Codex | |
| 4 | Prices, including `effectiveFrom` | 2 |
| 5 | Limits, input types and reasoning levels | 2 |
| 6 | Anthropic request rules, after the Claude 5.6 change lands | 2 |
| 7 | Home to child delivery | 2 |
| 8 | Drafting command, authoring files and the check in pull requests | 1 |
| 9 | Publishing workflow and the real public key | All above, and owner approval |

Until step 9 ships a real key, the app has no trusted feed key and makes no feed requests.

## Decisions for the owner

1. **Signing key.** Recommendation: a separate key, stored so that only the publishing workflow can read it after a manual approval.
2. **Default state.** Recommendation: on, because the goal is that every install benefits. This adds one background request to GitHub per refresh.
3. **Lower limits than the provider reports.** Recommendation: allow the feed to lower a limit but never raise it above the live value.
4. **Providers with a fixed model list.** Recommendation: leave them out of the first version. Letting the feed add models to a provider would be a larger grant of trust.
