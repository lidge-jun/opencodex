# Connections, Claude tier defaults and the Gemini switch

Base `050ab2da45`. The routes already existed, and only `PUT /api/claude-code` gains a field. Three of them carried an exemption because no command called them, and `ocx api policy` could not send one field the dashboard sends.

## Commands

| Command | Dashboard control | Route |
|---|---|---|
| `ocx connections` | Client connections panel | `GET /api/connections` |
| `ocx claude config set --tier-model` | CLI tier defaults, Save | `PUT /api/claude-code` |
| `ocx claude config tier-defaults` | Preview and Apply to Claude settings | `GET` and `POST /api/claude-code/model-defaults` |
| `ocx api policy --gemini` | Gemini API switch | `PATCH /api/protocols/settings` |

## Decisions

| Decision | Reason |
|---|---|
| The capability is `integration connections` and `ocx connections` is a root command for it | `scripts/generate-ocx-skill-surface.ts` refuses unknown root commands, and changing it needs a new release evidence pin. `ocx api-key` already works this way |
| `--tier-model` needs `--yes` and must be alone | The other `set` options save at once. A preview of one kind of change is only clear when nothing else is in the command |
| `PUT /api/claude-code` accepts `tierModelEdits` | `tierModels` replaces all four tiers, so two commands that name different tiers at the same time would lose one. The save applies the named tiers to the ones on disk under the config lock, so a tier that `ocx config set` wrote meanwhile is kept too |
| Saving and applying are two commands | The dashboard also has two steps, and only the second one writes Claude's own settings.json |
| `--plan-fingerprint` is optional | Without it `--yes` applies the preview it reads and prints. With it only the reviewed preview is applied |
| A Remote Link Child is refused | The Home would answer with its own files |
