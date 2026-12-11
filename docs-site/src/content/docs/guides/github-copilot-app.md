---
title: GitHub Copilot Desktop App
description: Route the desktop app's custom provider through your local OpenCodex proxy.
---

This integration configures **GitHub Copilot Desktop App**, not the GitHub Copilot CLI. It needs an existing desktop app database at `~/.copilot/data.db` and an unauthenticated loopback OpenCodex listener. Launch the desktop app once so it can initialize its database.

Open **Integrations → GitHub Copilot Desktop App** in the OpenCodex dashboard to preview and enable the provider, or run:

```sh
ocx integration client preview --client github-copilot-app
ocx integration client enable --client github-copilot-app
```

In the desktop app, select an `opencodex` model. Reopen the app if its model picker still shows the old list. The integration uses the Responses API and syncs eligible models when the OpenCodex catalog changes or you run `ocx sync`. This includes combo models but excludes direct `github-copilot/*` models to avoid routing back through Copilot.

Setup and catalog refresh are local to the machine running the OpenCodex proxy. If you use Remote Link, your Home does not apply this integration or sync its settings to linked Children.

To disconnect, run `ocx integration client disable --client github-copilot-app`, or use the dashboard toggle. If a change would remove models while an OpenCodex session is active, archive those sessions in the desktop app and retry. The dashboard's operation history lets you undo a change to the managed provider and catalog. Undo does not replace the database or revert other providers, settings, or sessions.

`ocx export --client github-copilot-app` prints reference JSON. Do not copy it over `data.db`; use the managed integration to write the database.
