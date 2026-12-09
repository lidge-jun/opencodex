# GitHub Copilot Desktop App Client Integration

`github-copilot-app` targets the desktop application's existing `~/.copilot/data.db`, not the GitHub Copilot CLI's `providers.json`. `src/clients/config-export/github-copilot-app.ts` builds the Responses custom provider and model rows. The export is reference JSON, not a database or a file the app imports. Apply and export require unauthenticated loopback admission; the provider carries no secret, admission header, or account ID.

## Row ownership

`src/integrations/github-copilot-app-io.ts` validates the observed SQLite tables, managed columns and regular-file paths. It projects only the reserved `opencodex` provider and its model rows into the common preview, ownership, snapshot and journal flow in [Client Integrations](integrations.md#data-flow). An existing provider with the same name and a different ID is never adopted. Changes to the managed settings and rows participate in drift detection; timestamps are maintained separately. Snapshots contain managed row values, not the database, WAL, sessions or unrelated providers. Undo restores those values and row IDs, not historical timestamps.

Writes compare the observed projection again inside a SQLite `BEGIN IMMEDIATE` transaction. They upsert changed rows, delete only obsolete rows for the reserved provider, and refuse a schema with unexpected triggers or writes that would cause foreign-key side effects. They never create, replace or delete the database. If any session for the provider is not archived, preview and write refuse changes that would remove the provider or any of its models. The write checks again under the SQLite lock because the app may start a session after preview.

## Catalog

Enable and owned refresh use the eligible routed catalog, including `combo/*` and excluding direct `github-copilot/*` models. The stable client model ID uses the full proxy selector as its logical key. Context and output limits are not guessed: the prompt ceiling is the context window minus the output ceiling (at least 16,384) when both limits are known and the context window is larger. The effort ladder is filtered to the app's six supported values, and the vision flag follows the catalog's image input capability.
