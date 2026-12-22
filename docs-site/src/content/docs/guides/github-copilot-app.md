---
title: GitHub Copilot Desktop App
description: Route the desktop app's custom provider through your local OpenCodex proxy.
---

This integration configures **GitHub Copilot Desktop App**, not the GitHub Copilot CLI. It needs an existing desktop app database at `~/.copilot/data.db` and an unauthenticated loopback OpenCodex listener. Launch the desktop app once so it can initialize its database.

Open **Integrations → GitHub Copilot Desktop App** in the OpenCodex dashboard to preview and enable the provider, or run:

```sh
ocx integration client preview --client github-copilot-app --operation apply
ocx integration client enable --client github-copilot-app
```

In the desktop app, select an `opencodex` model. Reopen the app if its model picker still shows the old list. The integration uses the Responses API and syncs eligible models when the OpenCodex catalog changes or you run `ocx sync`. This includes combo models but excludes direct `github-copilot/*` models to avoid routing back through Copilot.

Setup and catalog refresh are local to the machine running the OpenCodex proxy. If you use Remote Link, your Home does not apply this integration or sync its settings to linked Children.

To disconnect, run `ocx integration client disable --client github-copilot-app`, or use the dashboard toggle. OpenCodex won't remove the provider while it is linked to any session, even an archived one. Leave the integration enabled if you need to keep those associations. Archiving only lets a catalog refresh prune obsolete models that are no longer used by active sessions.

If an `opencodex` provider already exists, preview an overwrite before adopting it. OpenCodex refuses to overwrite settings that it cannot safely back up and restore. The dashboard's operation history can undo changes to the managed provider and model rows only. It is not a backup of `data.db` and does not restore other providers or sessions.

`ocx export --client github-copilot-app` prints reference JSON. Do not import it, merge it into SQLite, or use it to replace `data.db`; use the managed integration instead.
