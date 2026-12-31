# Local Orca Launch

`gui/src/pages/integrations/OrcaRoute.tsx` shows a shared Codex route when the local
launcher is unavailable. Otherwise the card and tab expose the same next-launch switch.
Switching modes leaves a running process alone. A missing endpoint (404) also
keeps the shared route. Other failed or malformed reads hide the controls and
offer a read-only retry. After a save, both views use the same resource to read
the current preference so a delayed reply cannot overwrite a newer setting.

The management handler is
`src/server/management/orca-routes.ts`. GET and PUT `/api/orca/route` read and save the
next launch mode. POST `/api/orca/launch` checks that the requested mode is still current.
Mutations accept only a boolean `enabled` field. All three require a current local
loopback or paired GUI session on the standalone IPv4 listener. Forwarded requests
are refused. Mutations require the same origin and the normal dashboard CSRF checks.
No endpoint accepts a command, environment, arguments or destination.

`src/clients/orca/launcher.ts` owns a Windows x64 launch preference in
`<OPENCODEX_HOME>/orca-route.json`. This file holds one boolean. There is no client
config contribution, installation count, rollback entry or bulk action. The dashboard
starts the fixed per-user Orca executable only when no instance is running. A private
child environment selects the private Codex helper ahead of the user's PATH and carries the
local inference port or direct mode. It never changes the system PATH or shortcuts.

On explicit launch, `src/clients/orca/launcher-build.ts` builds the packaged
`src/clients/orca/app-server.ts` with the running Bun executable. It stages the
result under the proxy home and publishes it in the managed `orca-launcher`
directory. A failed build leaves the previous file untouched and stops the
launch. Foreign directories and extra commands are refused. Listing the
route or changing the preference never builds or launches the helper. Compiled
standalone builds, which have no source entry point, retain the shared route.

Both detection and launch use `src/clients/orca/route.ts` to find the native
executable in the fixed per-user npm prefix. The nested platform package takes
precedence over its sibling installation. A missing executable disables launch.
The helper delegates to the native npm Codex executable, drops its private PATH entry
and adds per-process endpoint overrides only for an Orca stdio initialization.
The short-lived `orca` client alone receives the display projection in
`src/clients/orca/protocol.ts`. It matches up to eight pending request IDs by
type and value. Concurrent reads share an in-flight quota lookup in the
launching proxy's home and require the same loopback port. `orca_desktop` chat, unrelated
clients, RPC errors, unrecognized limits and oversize lines stay byte-transparent.
The projection uses only fresh, capacity-weighted routable windows. Orca reads
`usedPercent` even when another surface shows remaining capacity. The projection
rounds usage down below 99.5% and reports 100% used at or above that cutoff.
It preserves credit and plan metadata and omits a shared reset timestamp.
