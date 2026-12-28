# Client Contract

This document owns what a caller sends to the client integrations of the management API and how it names their state. The
dashboard and `ocx client` share one contract, so an action cannot mean one thing in a browser and another in a terminal. What a
change does to a client file is owned by [Client Integrations](integrations.md), and who may write by
[Integration Writer Lock](integration-writer-lock.md).

## Owner

`src/integrations/client-contract.ts` is the only place that spells a client request:

- the client families and their rosters: native, gateway, observed (Cursor) and file;
- the path, query and body of every read and change;
- the projection of an older server's detailed state onto the six states of `src/integrations/unified-state.ts`.

`gui/src/pages/integrations/client-request.ts` and `sendClientRequest` in `src/cli/integration-input.ts` send what it builds.

The dashboard bundles and type-checks the file, so it imports only modules without Node or Bun dependencies, types included. The
server takes the types it shares with a browser from it.

## Selecting a configuration

Aside addresses a profile by account ID in the path. Hermes addresses one by name in the query, and a verb that every client
shares names the client beside it. A selector for any other client throws instead of being dropped, because the request would then
change another configuration than the one that was named. So does a preview, recovery or undo of Aside without a profile.

Remote Link routes only Hermes's default profile. A change of a named one is no Home decision, and the CLI does not mention
Children after it. The same holds for a file client that `ROUTE_CLIENT_IDS` does not name, such as Gemini CLI. On a Child every
`ocx client on` and `off` is refused with a command that works on the Home. It is `ocx route to` for this Child, or `ocx client` for the
Home itself when the client or its options have no setting per Child.

## Terminal

`src/cli/client-command.ts` owns `ocx client`. Switching, history, undo and preview are delegated to the handlers of
`ocx integration client`, `ocx integration native` and `ocx connect|disconnect`, so Home and Child decisions, plan binding and
refusals have one implementation.

- `--json` prints the server's payload. The older spellings keep their own output, including the reduced receipt of a bound change.
- `list` (`ocx.clients/1`) and `doctor` (`ocx.client-doctor/1`) combine four sources. One that cannot be read is named in
  `unavailable` and exits 1, while the other rows are printed. When none can be read, the first error is the result.
- `doctor` judges Aside and Hermes by profile, because that is how they are changed. An interrupted change of a profile Aside no
  longer lists is named without a command, because nothing can settle it until the profile is back. `unlistedPending` on Aside itself
  tells it from one of a listed profile, also when it is in a store that a listed profile does not use, so both are reported when both
  exist. A record in any of Aside's own stores that cannot be read (`unavailableEvidence` on Aside itself) is always reported, also beside a listed profile that is unavailable for a
  reason of its own and beside an interrupted change.
- `doctor` reports settings the server calls `unsafe` even when the client's app was not detected. Aside is the exception. Its row
  is also `unsafe` when Aside is absent, so without a listed profile it counts only with `unavailableEvidence`, which
  `src/integrations/aside-profiles.ts` sends when an account list or a store exists and cannot be read. An interrupted change
  stays `recovering` there after the account list is gone.
- The sign-in mode of a [Gemini CLI](gemini-cli.md) that was never connected is a `conflict`. `doctor` reports it only when the client is
  named, because every user has one.
- `canDisconnectClient` tells the dashboard's switch and `doctor` when switching off works in a state that blocks switching on. The
  server sends `canDisconnect`, and Kilo's candidate issues are recognized without it.
- `recover` and `doctor --retry` [settle an interrupted change](integration-recovery.md#retry) and start no other one. An
  operation that did not take effect is named with the command that repeats it.
- Exit codes: 0 done or nothing to fix, 1 needs attention, unread or failed, 2 usage with nothing sent, 4 not found, 5 refused.

`src/cli/capabilities-client.ts` declares the new verbs under `integration client`, as `ocx connections` is declared under
`integration`. `ocx client` is a root command over the same rows, so the operating reference needs no root of its own. The two spellings differ in `list`, `status`, `sync` and `history remove`, so `src/cli/client-help.ts` gives `ocx help client` its own grammar and keeps `ocx help integration client list` on the older command.

## Verification

`tests/cli/cli-client-command.test.ts` runs the dashboard's API functions and `ocx client` against one recorder and compares
requests and results. It also covers the exit codes, a Child, and recovery and Hermes profiles against the real routes.
`tests/integrations/client-contract.test.ts` holds the rosters to the server's.
