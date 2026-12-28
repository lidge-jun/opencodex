# Dashboard Version Mismatch

What an open dashboard may do when the running server is another build, and when it reloads by itself.

## Comparison

An open dashboard keeps the code it was loaded with while the server under it is updated or rolled back. `gui/src/runtime-compatibility.ts` compares `__APP_VERSION__` and `__APP_BUILD_SHA__` (Vite defines; the commit is the one `scripts/update-contract.ts` records, null without git) with the answer read by `gui/src/server-build.ts`: the capability document (negotiated by `src/protocols/runtime-capabilities.ts`), else `/healthz`, else `/api/system/health`. The shell polls every 30 seconds and shows the result in the version label and a banner.

| Server | Management writes |
| --- | --- |
| Same version, or not identified yet | All |
| Newer, not orderable, rebuilt from another commit while the page was open, or naming an unknown requirement | None. Reads, the registry's non-mutating POST routes, sign-in and sign-out continue |
| Older, or without the capability route | Only routes v2.100.38 has |

## Write guard

`gui/src/api.ts` runs the guard before it sends a write, before each replay after a 401, and in `fetchDesktopSession`, whose check does not renew the session. Every write is decided by a fresh answer; the poll and the last known state never authorize one. A refused write returns 426, a server that cannot be identified gives 503, and a refused session gives 401. Nothing is sent in any of these cases.

An answer counts only for the session it was read under. Dashboard sessions exist only in the process that issued them (`src/server/gui-session.ts`), so a token that is unchanged from before the check until the send cannot belong to a server started since. If the session changed, the check runs again, three times at most, and then the write is refused. A replaced server rejects the old token with 401, and the replay is checked again. An admin token is accepted by every process, so a write that carries one also names the build it was checked against in `X-OpenCodex-Expected-Build`. `src/server/expected-build.ts` answers 412 to any other build before the request is dispatched. `DELETE` on the Hub relay credential returns earlier (`src/server/hub-relay-auth.ts`): a Child gives up its own lease with its API key, never from the dashboard, and must be able to on any build. v2.100.38 and older ignore it, but the server that replaces them does not. A dashboard on another origin may send the header only if the server advertises `expected-build/1`, because an older CORS answer would block the whole write; without it, an admin-token write from there is refused. While the page unloads no check can finish. A write is then sent under the session the last answer was read with, which binds it to that process even if another check is still running. With an admin token or a renewed session only the `CLEANUP_WRITES` are sent, naming the checked build, and only if that server compares it. They let a closing page cancel the provider login it started; a replaced server that ignores the name has no login of this page to cancel.

`src/protocols/management-write-compatibility.ts` holds the route lists, and `gui/src/management-write-routes.ts` matches requests against them. `gui/tests/management-write-routes.test.ts` compares them with `src/server/management/route-registry.ts` and the recorded v2.100.38 writes, so a new write route must be listed. The same file lists new fields and values on routes v2.100.38 already had, such as `quotaPolling` on `PATCH /api/providers`. No test can find those by itself: add one there when a dashboard change starts to send it.

The dashboard checks all Colab writes against the legacy list. For shared login, code submission, account selection, removal and logout routes, it checks `google-colab` in the JSON body or the provider query parameter. Other query parameters are not passed to the guard. Login cancellation stays a cleanup operation.

## Source checkouts, Hubs and Children

A same-version commit difference that already exists when the page first asks comes from a source checkout. Refreshing cannot fix it, so writes continue and only the version label marks it. Vite's dev server skips the version comparison. On a connected machine the page is compared with its own listener, and a Hub managed directly is compared separately for writes to the Hub. A relayed Hub or Home accepts no management writes and is not asked.

## Automatic reloads

The dashboard never reloads because of a mismatch. It reloads by itself in two cases, and never while `gui/src/unsaved-input.ts` reports input that could be lost: after an update started on the Dashboard page, and when a file under `/assets` is missing. `gui/src/lib/chunk-recovery.ts` allows the second at most once per server build and tab, recorded in `sessionStorage` before the reload and never cleared. Without an identified build or working storage it does not reload. Afterwards the page explains what is missing and offers the refresh. Remote Link still reloads after a join the user requested, because the page changes role.
