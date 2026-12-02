---
title: Codex App model picker
description: How opencodex models appear in Codex App, Codex CLI, and Codex TUI through the shared Codex catalog.
---

opencodex does not patch Codex App. It writes the same Codex configuration and model catalog that
Codex CLI/TUI use. The app-server reads that shared state, but some Codex Desktop releases apply a
second remote model allowlist in the renderer and can still remove routed rows from the picker.

OpenAI entries use two credential routes: native Codex login and the namespaced
`openai-apikey/<model>` API-key transport. Changing `codexAccountMode` between Pool and Direct by
itself does not change picker ids. When account-qualified picker rows are enabled by
`codexAccountPickerEnabled` and `codexAccountNamespaces` has eligible selectors whose
mapped accounts still exist, however,
opencodex adds separate `<selector>/<native-openai-model>` rows for the mapped accounts and hides
the bare native rows from the Codex picker. Selector labels are user-chosen public names with no
built-in account-role meaning. Selecting a qualified row uses only its mapped account, does not
change the active Pool account, and fails closed instead of switching accounts when the target is
unavailable. If Codex's account-scoped catalog contains a visible, API-supported OpenAI-family id
that is not yet in opencodex's static set, the exact id is preserved as a selector-qualified row
for eligible main-account selectors; it is not copied to an unrelated account and is not added to
the bare or API-key model list. The row is matched on the field shape a real catalog row has,
which filters malformed entries — it does not prove the id came from an upstream response, since
the cache is a user-owned file. See [Exact Codex account selectors](/reference/configuration/routing/#exact-codex-account-selectors).

`gpt-daybreak-blue-latest` is account-gated. opencodex checks each authenticated ChatGPT account's
own Codex model roster before advertising or routing it. In Pool mode, the bare row exists only when
at least one eligible Pool account reports the slug. In Direct mode, the bare row follows the main
account used by the local catalog, and each request also checks the forwarded caller credential (or
the stored main credential when an OpenCodex admission bearer is substituted). A
`<selector>/gpt-daybreak-blue-latest` row exists only when that selector's mapped account reports it.
Pool routing excludes unentitled accounts. If no roster can be confirmed, the gated row fails closed
instead of spending a prompt on an upstream 400.

If a request says OpenCodex could not confirm access, check the model list for the account
selected for that request. A missing or inconclusive list leaves access unknown. An omission
is evidence of denial only for an account whose confirmed list was obtained with a client
version that can discover the model. Pool messages describe the accounts OpenCodex checked.
A local HTTP 400 for these checks occurs before the generation request reaches OpenAI.

`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna` and `gpt-6-astra` are deliberately **not** gated that
way: they are listed on every install, whatever the entitlement roster says. opencodex asks upstream
under a client version new enough to return them, but it cannot make an answer appear — an
unconfirmed account, a timed-out lookup or a shard that has not caught up would otherwise make the
model disappear from the picker with no explanation. Listing them means the request is sent and you
see the real upstream status instead. An account that does not have one of these models will get an
upstream refusal at request time rather than an absent row, and in a multi-account Pool the request
is no longer steered to the account that owns the model first. `disabledModels` is the lever for
hiding any of them.

A separate, explicit `customModels` entry can expose the same selection as
`openai/gpt-daybreak-blue-latest` through the canonical Codex-login forward provider:

```json
{
  "customModels": [
    {
      "id": "daybreak-codex-forward",
      "provider": "openai",
      "modelId": "gpt-daybreak-blue-latest"
    }
  ]
}
```

Only that exact provider, endpoint, and model id receive the pinned Sol capability snapshot:
a 272,000-token window with automatic compaction at 244,800 by default. Setting the model window to 922,000 moves compaction to 829,800. The row also inherits native reasoning and Codex tool
metadata. On Codex login, OpenCodex checks the selected account for `gpt-daybreak-blue-latest`
and then selects a concrete model that the same account lists for `daybreak_blue`. By default OpenCodex selects the newest eligible model. Pin a model in the OpenAI (Codex login) provider settings to require that exact model. In the request log, `wireModel` is the model sent.
