# GitHub Copilot CLI Client Integration

GitHub Copilot follows the shared [client-integration ownership contract](integrations.md); this page records only what is specific to it.

## GitHub Copilot settings ownership

The GitHub Copilot CLI (`github/copilot-cli`) reads custom providers from JSON at
`providers.json` under `COPILOT_HOME`, default `~/.copilot`. `COPILOT_PROVIDERS_CONFIG` names the
file outright and wins over the directory. `githubCopilotConfigPath` in
`src/clients/config-export/github-copilot.ts` resolves that file once for export and writing, and
`githubCopilotHomeDir` resolves the directory detection reads. Both overrides go through
`absoluteClientPath`, so a relative value refuses with `ClientPathError`: the proxy and the CLI
can run from different working directories. Detection reads the directory itself, which the CLI
creates on its first run. The [GitHub Copilot Desktop App](github-copilot-app.md) client detects the same
~/.copilot directory, so either product shows both clients as installed; their writes never overlap
(providers.json here, data.db there), and detection cannot use providers.json because a fresh CLI
home has none yet.

The managed contribution is two fragments. `providers[name=opencodex]` is one provider with
`type: "openai"`, the proxy's `/v1` root as `baseUrl`, and the non-secret
`LOOPBACK_API_KEY_PLACEHOLDER` from `src/clients/config-export/constants.ts` as `apiKey`. Copilot's
`openai` type covers OpenAI-compatible endpoints and defaults to Chat Completions, so the CLI
appends `/chat/completions` itself. `models[id=<selector>]` holds one row per normalized export model,
Fast rows included. Both `id`, which the CLI shows in its picker, and `wireModel`, which it sends as
the model name, are the provider-qualified proxy selector: the one value unique per routed model, so
a model and its Fast row, or one slug offered by two providers, never share a row. `maxContextWindowTokens` and
`maxOutputTokens` carry the total window and output ceiling separately. `maxPromptTokens` uses
the declared input ceiling or the positive remainder after reserving output, whichever is smaller
when both are known. A total window alone does not establish a prompt budget. Declared input
modalities determine `capabilities.supports.vision`.

Copilot stores `apiKey` as plain text and treats a `$ENV` string literally, so there is no safe
place for a real credential. Exports reject a listener that needs an admission header, and the
writer's admission gate refuses apply while still permitting cleanup after a bind change.
`githubCopilotApplyRefusal`, the spec's `validateApply`, refuses apply and refresh when the
catalog is empty, an id does not read back unchanged through the managed selector parser, or two rows
share an id, because the ownership record could not name each row and disable would not find it again. Disable and Undo stay
available.

The user's other providers and model rows are sibling array elements and survive every write, with
one exception: a user row whose `id` equals a routed selector is the managed row. A normal apply
refuses that conflict; an explicit overwrite replaces it, a later disable removes the replacement
without restoring the original row, and only Undo restores the pre-write snapshot. The
fragments declare no refreshable paths, so an edit to the owned provider or a model row classifies
as a foreign edit and refuses refresh and disable until the operator replaces or restores the
block. `ocx export --client github-copilot` asks the live `/api/client-config` route, like Qoder,
Raycast and Factory Droid. Owned-catalog refresh in `ocx sync`, `/api/sync` and catalog refresh
includes GitHub Copilot. The managed path templates live in `src/integrations/mutation-plan.ts`,
and tests/clients/copilot-cli-client.test.ts covers the contract: the generated document,
relocated-home detection, apply and Undo, shared `ClientPathError` refusal, owned cleanup after
the bind changes to require admission, and the unaddressable-id refusal.
