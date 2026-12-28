---
title: Open Design
description: "The opendesign builtin provider: device-authorization control key, inference-key model calls, and workspace quota windows."
---

`opendesign` is the built-in Open Design Cloud provider. It speaks OpenAI-compatible chat on
`https://amr-link.open-design.ai/v1` with an inference key (`sk-amr_…`) pasted into provider
config, while `ocx login opendesign` runs Open Design's device authorization and stores the
separate control-plane key that billing reads use. The two credentials never cross planes: the
control key never signs model calls, and the inference key cannot read quota.

Account quota reads the control plane (`https://amr-api.open-design.ai`): one account quota report
containing a window for each workspace, labeled by workspace ID, from
`GET /api/v1/workspaces`, then `GET /api/v1/workspaces/{id}/billing/preflight` for each — at most
25 workspaces; a workspace whose preflight fails or is invalid is omitted from the returned
windows while the others still report. Each coding-plan window (5-hour and 7-day) becomes one
quota window in that report. The contract is public source: Open Design's own daemon
([`nexu-io/open-design`](https://github.com/nexu-io/open-design), Apache-2.0) implements these
routes in [`apps/daemon/src/integrations/vela.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela.ts),
[`vela-console-origin.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela-console-origin.ts)
(model-plane `amr-link` URL), [`vela-billing.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela-billing.ts)
(billing preflight, via the `funding-check` route) and [`vela-wallet.ts`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/apps/daemon/src/integrations/vela-wallet.ts),
and the runtime contract is written up in
[`docs/testing/amr-runtime-contract.md`](https://github.com/nexu-io/open-design/blob/84b2d940fc30b01360c2adf65c799c6c674f4d32/docs/testing/amr-runtime-contract.md).
The Vela CLI that runs the device flow is published on npm as
[`@powerformer/vela-cli`](https://www.npmjs.com/package/@powerformer/vela-cli). Because these
routes have no separately published API reference, reports keep the `reverseEngineered` flag.
Window resets are anchored recurring schedules (`resetMode: "anchored_recurring"`): the next
reset is a fixed clock time, not an offset from the last observation.
