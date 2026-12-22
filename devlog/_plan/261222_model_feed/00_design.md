# Model feed design

Status: proposal. Nothing here is implemented.

## Goal

A user can use a newly released model without updating OpenCodex. The owner can later publish its limits, prices, reasoning levels and request rules without an app release.

There are two layers.

1. A model that a provider already lists appears and works with safe defaults.
2. The owner publishes a small signed data file, the model feed. It fills in or corrects details for every install.

Most of the feed only describes models that a provider lists or that the user configured. The one exception is a later step called offers, which can add a model id to a built-in provider whose list is fixed. See [Offers](#offers).

## What happens today

Measured on `c7e7e8587` with empty homes, before #10016. That change turns the Claude request rules into version floors, so the Claude column must be measured again after it lands.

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

- Vendors are lowercase lookup keys starting with a letter and containing at most 64 letters, digits or hyphens. New well-formed reasoning levels are accepted without assigning them a rank.
- In a model row, only `vendor`, `id`, `source` and `verifiedAt` are required. A missing field means the next authority answers. A default reasoning level may come without a list of levels. The client uses it only if the levels it ends up with include it.
- A price row is complete or it is ignored. It needs all four rates and `effectiveFrom`. Input and output cannot both be zero, because the cost code already reads that as no price.
- `source` is one of `vendor-docs`, `vendor-api`, `vendor-announcement` or `measured`. The source link lives in the repository's authoring file and is removed when the feed is built, because the feed carries no URLs.
- `aliases` lists extra spellings, such as a dated id. The client never guesses that a dated id equals its base model. IDs, aliases and successor IDs cannot be URLs.
- Ids are compared the way existing lookups compare them, ignoring upper and lower case and treating `.` and `-` as equal. Two rows that differ only in that way claim the same model.
- The payload is compact JSON exactly as the builder writes it. The client writes the parsed value out again and refuses the file if the text differs. This rules out repeated keys, which JSON parsers silently resolve.
- `successorOf` is information only. The drafting command uses it to prefill a row. The client never follows a chain of successors.
- The format has no field for a URL, header, credential, code or prompt text. Unknown fields are counted and discarded without exposing their names or values. A bounded `requires` list names fields or features the row needs; an unknown requirement or malformed list makes the client ignore the row.

### Older clients and newer feeds

| The client meets | What it does |
| --- | --- |
| An unknown top-level list | Ignores that list and uses the rest |
| An unknown field in a row | Counts and discards the field, keeping the rest of the row |
| An unknown input modality or source label | Leaves the modality out, or reads the source as `other`, and keeps the row |
| An unknown required field or feature, rule name or rule value in a row | Ignores that row and uses the rest |
| An unknown `schema` version | Refuses the file and keeps its last good copy |

Ignored lists and rows are counted in the status output. An unknown list has no row limit of its own, because the 1 MiB limit on the whole payload already bounds it. This behavior ships in step 1, because later lists such as offers depend on it.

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
| 2 | Live provider report for that account | Feed | Feed or built-in verified price, by the rule below |
| 3 | Feed | Built-in version rules | Other built-in prices |
| 4 | Built-in data | | models.dev |
| 5 | Inference | | OpenRouter |

### Where this order conflicts with today's code

1. **Live limits do not simply win today.** `clampObservedModelLimits` takes the lower of the live and built-in limit. Built-in OpenAI models ignore live limits completely, because the live row for GPT-6.1 Sol says 272,000 while OpenAI's published default is 500,000. Letting live values win everywhere would undo that correction. The proposal is to keep both behaviors and let the feed replace the built-in number inside them. The feed can then correct a built-in limit, but it cannot raise a limit above what a provider reports for an account.
2. **One vendor price cannot override every provider.** Built-in prices are stored per provider, and a reseller, Cursor or a subscription plan can charge differently from the vendor. A feed price therefore applies directly only to the vendor's own provider. For other providers it is used where the vendor's built-in price is used today, after their own price and before models.dev.
3. **An app update can be newer than the feed.** If the feed always won, an old feed row would hide a price corrected in a later release. A built-in price therefore replaces the feed price when it was verified later, but only for requests made on or after the day it was verified. A built-in price without a verification date never replaces a feed price.
4. **Costs are calculated when they are displayed.** A changed price would rewrite the cost of past usage. The feed therefore keeps the full price history. A price change adds a row with a new `effectiveFrom`, and the validator refuses a feed that removes or edits an older price row without a stated correction. The price lookup is cached by provider and model only, so this needs the request time in that lookup.

For the vendor's own provider, a request made on day D is priced in this order.

1. Take the feed row with the latest `effectiveFrom` that is not after D. If there is none, use the built-in price exactly as today.
2. If a built-in verified price has a later `verifiedAt` than that row, and that date is not after D, use the built-in price.
3. Otherwise use the feed row.

For example, a feed price takes effect and is verified on January 1, and a different built-in price is verified on March 1. A request in February keeps the feed price. A request in April uses the built-in price, until a feed row with a later `verifiedAt` replaces it.

Requests older than every feed row keep today's limitation. They use the current built-in price, which an app update can change.

**Long-context and Fast surcharges stay in the app.** A feed price replaces only the base price. A new model with its own surcharge is underestimated until the format gains a field for it.
**Providers that refuse online prices** (`skipOnlineCatalog`) also ignore feed prices.

Two limits come from Codex itself. A native GPT model needs a base prompt in its catalog row, and the feed carries no prompt text. The row therefore comes from the account's live model list, or from the Sol template for a configured model, and the feed only adjusts its numbers and effort levels.

## Client behavior

- **Reading.** Request code reads an in-memory snapshot synchronously. It never waits for a download or a file. `src/router.ts`, `src/server/lifecycle.ts` and `src/server/responses/core.ts` must not import the downloader. The import graph test gains that rule.
- **Storage.** The last accepted envelope is kept as one file in the OpenCodex home, replaced atomically, and verified again when it is loaded. Its own revision is the highest accepted revision, so the two cannot disagree after a crash. A new envelope must have a higher revision. The same revision is accepted only with identical payload bytes, which changes nothing.
- **Lost or damaged copy.** A missing, unreadable or unverifiable file counts as no copy, and the minimum revision built into the app applies. Someone who can also control the download could then replay an older signed feed down to that minimum. Turning the feed off keeps the file, so this does not happen through the setting.
- **Refresh.** It runs with the existing catalog refresh, at most once an hour, and uses `If-None-Match` only while a verified copy is in memory. An unexpected "not modified" answer counts as a failure. A failure keeps the last good copy and is recorded. Consecutive failures increase the retry pause from one minute to at most one hour; success resets it.
- **Installs that do not manage Codex.** The refresh currently stops early for them. The feed and OpenCodex's own model list are refreshed before that point. `CODEX_HOME` is still written only with opt-in.
- **Linked machines.** A child asks only its Home, through a read-only route that returns the same envelope. The child verifies the signature itself, so a Home cannot alter the feed. If the Home is too old to have the route, the child keeps what it has.
- **Hand-picked lists.** The feed never changes `selectedModels` or `disabledModels`. The `admit` policy remains the opt-in.
- **Setting.** `modelFeed.enabled: false` stops downloads and ignores the stored copy.
- **Status.** `ocx status` and the dashboard show revision, issue date and age, last successful check, last error, number of ignored rows, and whether the copy is stale. A copy is stale after seven days without a successful check. Stale data stays in use.
- **No network.** With no stored copy, every lookup falls through to today's behavior.

## Offers

Some built-in providers have no usable live model list, so their models are fixed in the app. The third list, `offers`, lets the feed add a model id to one of them.

```json
{ "offers": [ { "provider": "claude-cli", "id": "claude-opus-5-9" } ] }
```

- A row holds an existing built-in provider id and a model id. It has no other field.
- It adds the id to that provider's built-in list. It cannot remove a model, change the default, add a provider or change a destination.
- It applies only while the configured row still matches the built-in destination and adapter. An edited or custom base URL never receives offers.
- It applies only to providers whose list is fixed. For all others the live list decides.
- `selectedModels` and `disabledModels` are never changed by the offer itself. An offered model follows `newModelPolicy` like any other arrival. The policy code skips fixed-list providers today, so this step has to include them.
- Each provider takes at most 50 offered ids.
- Withdrawing an offer removes the id again, unless the user has configured it.

An offered id is not proof that the account may use the model. The provider's own error is shown if it refuses.

### Which providers it helps

The loaded registry has 21 providers with a fixed list, out of 126. A text search finds more because it also counts comments.

| Group | Providers | Offers |
| --- | --- | --- |
| Command-line tools that do not publish a list over HTTP | `claude-cli`, `step-cli` | Useful |
| Subscription plans whose live list is missing, wrong or includes models outside the plan | `dsh-account`, `meta-muse`, `cline-pass`, `morph`, `zhipu-bigmodel-responses`, `volcengine-coding-plan`, `volcengine-agent-plan`, `alibaba-token-plan`, `alibaba-token-plan-intl` | Useful, after checking that the plan includes the model |
| API services whose public list mixes in other model types or cannot check a key | `meta-model`, `volcengine`, `abliteratedllm`, `notholy`, `nodecode`, `nodehelix` | Useful for chat models only |
| Already adds models from the signed-in account | `kiro` | Rarely needed |
| One fixed choice by design | `jev`, `mistral-vibe-acp`, `mimo-free` | Stay fixed, for the reasons below |

Three providers stay fixed.

- `jev` is a decision service. It has no model a user can select, so an offered id could not be used.
- `mistral-vibe-acp` runs the model configured in Vibe itself. OpenCodex cannot switch it, so an offered id would run the same model under another name.
- `mimo-free` is deprecated and its requests fail. The entry only keeps old saved settings readable, so new models should not be added to it.

The group of each provider follows the comments in the registry. Before publishing the first offer for a provider, its current documentation has to be checked.

## Safety

| Risk | Handling |
| --- | --- |
| Altered file or untrusted mirror | Minisign signature checked against a key built into the app |
| Feed key used to sign an installer | Separate key, and the updater does not trust it |
| Another signed file passed off as a feed | The signed comment must name the feed schema and the same revision |
| Old feed replayed | The revision can only rise. The same revision with different bytes is refused. The app also carries a minimum revision for new installs |
| Server withholds updates | Cannot be prevented by a signature. The stale state makes it visible |
| Oversized or hostile file | 1 MiB payload, 2,000 rows per known list, 128 characters per id, 16 aliases per row, fixed number ranges, strict UTF-8 |
| Two rows claim the same model | Both rows are ignored for that model |
| Mistaken or malicious signed data | Worst case is a wrong price, limit or request shape. The format cannot change a destination, credential, prompt or saved model selection |
| Mistaken or malicious offer | Worst case is an extra model id shown under a built-in provider. A request for it goes to the provider and account the user already set up, and could cost more than expected if the user picks it. Destination matching, the 50 id limit and `newModelPolicy` apply |
| Lost or stolen feed key | The app accepts two built-in keys so a replacement can ship ahead of time. Removing a key needs an app release |

The user can always override a wrong value with their own setting or turn the feed off.

## Owner workflow

1. `bun run model-feed:draft claude-opus-5-9` reads vendor and public listings and writes one authoring file with a source link for each value. Values it could not confirm are left out and listed.
2. The owner edits the file and opens a pull request. The validator runs in the normal checks. It rejects unknown rules, duplicates, missing sources and values that disagree with the bundled data without a stated reason.
3. After merging, the owner starts one manual workflow. It builds the payload, sets the revision to exactly the previous published revision plus 1, signs it and publishes it. There is no trigger on `dev`.

The proposed location is one asset on a fixed GitHub release named `model-feed`, marked so that it never becomes the latest release. The docs deployment and the desktop updater both read the latest release, so the publishing change must prove that they still see the app release.

### Conditions for the first app release with a trusted key

A release that contains a trusted key must meet all of these. Until then the key list stays empty and the status is `no-key`.

- `bun scripts/model-feed-baseline.ts --check --published <file>` is a required step of the release, and a failure stops it. It also runs before every later app release and every key change. `MODEL_FEED_MIN_REVISION` is raised to the published revision each time.
- The publishing tool refuses a revision that is not exactly the previous published one plus 1.
- The publishing tool refuses a price row whose cost depends on a rate that an app version in use does not know, for example a surcharge for long context, unless the row names that rate in `requires`. Older apps then drop the row and use their built-in price. Without this rule they would ignore the rate and show the cost too low.
- The owner has approved the key, its storage and the publishing workflow. [01_owner_guide.md](01_owner_guide.md) explains the decision in plain words.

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
| 9 | Offers, with a separate security review | 1, 2 |
| 10 | Publishing workflow and the real public key | All above, and owner approval |

Until step 10 ships a real key, the app has no trusted feed key and makes no feed requests.

## Decisions

| Question | Decision |
| --- | --- |
| Default state | On, with a setting to turn it off. The documentation must mention the extra background request |
| Limits | The feed may lower a limit and never raises it above the live value |
| Providers with a fixed list | Covered by offers as a separate step before publishing is switched on |
| Signing key | Open. The owner decides. The recommendation is a separate key that only the publishing workflow can read after a manual approval |
