# Google Colab

`src/colab/` is an optional subsystem that uses a Google account's own Colab plan. It holds the sign-in, its settings, a status, the runtimes OpenCodex creates, the jobs that run code on them, and the tools for coding agents. A user who never signs in to Colab executes none of it.

## Login-only provider

- `google-colab` is an entry in `OAUTH_PROVIDERS` (`src/oauth/provider-table.ts`) with `loginOnly: true` and without `providerConfig` or `defaultModel`. `oauthLoginWritesProviderRow` in `src/oauth/index.ts` is the one place that decides whether a login touches `config.providers`; it answers no for `chatgpt` and for every login-only entry.
- `src/providers/login-only.ts` names the login-only ids as pure data, so shared code can ask without loading the feature. A test keeps that list equal to the table.
- The name is reserved. `providerManagementConfigError` refuses a provider row called `google-colab`, `routeModel` refuses a hand-written one, and `mayResolveModelsOAuth` gives it no token. A user may have had a provider of this name before: the refused request and `ocx doctor` both say that it needs another one (`reservedProviderNameAdvice`).
- `GET /api/oauth/providers` leaves login-only ids out, because the dashboard and the full `ocx account list` treat every id in it as a provider that brings models. Sign-in, status and sign-out accept them, and `ocx status` lists the sign-in.
- `listLiveOAuthAccountKeys` counts a stored login-only account as live without a config row. Otherwise a settings change during a renewal would drop the mark that asks for a new sign-in.
- The general token resolvers in `src/oauth/index.ts` refuse a login-only account, because their callers take the destination from a config row. `getLoginOnlyAccessSnapshot` is the only way to the token. `src/colab/google-api.ts` asks for the token of a named account; `loginOnlySignInEnded` only looks whether there still is one.

## Saved accounts

Several Google accounts can be saved, one of them is in use, and only the user changes which. There is no pool, rotation or failover, because Colab forbids several accounts used to get around its limits.

- A sign-in never selects. `saveCredentialWithReceipt` keeps the active account of a login-only provider, so another account is saved beside the one in use, and a saved one is only renewed. Google's account ID tells them apart, and a sign-in without it is refused.
- `ocx colab accounts` lists them from `auth.json` alone, with the plan that the last status of each one stored (`setAccountPlan`). `ocx colab use` switches by number, alias or a part of the address through `PUT /api/oauth/accounts/active`, or in the same store when no proxy runs. An unclear text lists the matches and changes nothing. The route waits up to 5 seconds for a renewal of the chosen account and answers `needsReauth` when its sign-in has ended.
- `src/cli/colab-accounts.ts` is behind `ocx account use`, `alias` and `remove google-colab` as well. It refuses an agent-driven run with `agent_consent_required` for every command that would change the account in use, which includes signing out of it while others are saved.
- Nothing else switches: not a limit, not missing hardware, not an expired sign-in. The status, the tools and every error are about the account in use and never say that others are saved.
- Signing out, or removing the account in use, puts the first usable saved account in use, as for other providers. The route answers its name in `accountInUse`, and the command prints it. `signOutOfOAuthAccount` fixes the account before its runtimes are given back, so a switch meanwhile cannot remove another one.
- One Google client serves all of them, so it stays bound until the last account is gone.

## Shared Google sign-in

- `src/oauth/google-client.ts` is the Google sign-in for OpenCodex's own Google features: client choice, PKCE, token exchange, renewal, granted-scope check and error codes. A feature passes a `GoogleService`: its provider id, name, scopes, texts and a reader for an imported client. `src/oauth/google-colab.ts` is that description for Colab and the only one today. Google Antigravity does not use it, because its terms tie that sign-in to Google's own app.
- The login uses PKCE, a loopback callback on `127.0.0.1` with a free port, and the scopes `openid` and `email` plus those of the service, which for Colab is `https://www.googleapis.com/auth/colaboratory`. It saves nothing when Google reports a grant that lacks a service scope. The browser step has 15 minutes; after that the error says so and names the login command.
- The callback page that all browser sign-ins share refuses an answer with a foreign `state`, tells the user that the page belongs to an earlier or a different sign-in, and leaves the one under way waiting.
- `GoogleAuthError` carries fixed text only. Google's error code survives when it is on a fixed list, its description never does. `invalid_grant` on renewal marks the account for a new sign-in; every other failure keeps it.

## Which Google client is used

The first complete client in this order is used. An id works only with its own secret, so half a pair counts as absent.

| Order | Client | Where it is set |
| --- | --- | --- |
| 1 | The user's own, called `imported` | `ocx colab setup <client-file.json>` |
| 2 | OpenCodex's own for this service, called `built_in` | `OPENCODEX_GOOGLE_COLAB_CLIENT_ID` and `OPENCODEX_GOOGLE_COLAB_CLIENT_SECRET`, else `OPENCODEX_GOOGLE_SERVICE_CLIENTS` |
| 3 | OpenCodex's common one, called `built_in` | `OPENCODEX_GOOGLE_CLIENT_ID` and `OPENCODEX_GOOGLE_CLIENT_SECRET`, else `OPENCODEX_GOOGLE_CLIENT` |

- `src/oauth/opencodex-google-client.ts` holds both constants and nothing else. They are empty: OpenCodex ships no Google client until its maintainers register one that belongs to the project. Once a value is there, `ocx login google-colab` works without any setup, and no setup text appears.
- A service with a broad scope takes a client of its own, because Google's unverified-app screen and user cap would otherwise reach every service on the common client.
- The variables must be set for the running proxy as well as for the command, since both renew tokens. Not every agent is kept away from them: the scoped environments of the coding-agent adapters leave `OPENCODEX_` names out, but the remote workspace agents, Cursor's native local execution and every program started from the same terminal inherit them. Import the client instead when its secret must not be handed to them.
- Only the client that issued a token can renew it. An imported client therefore cannot be added, replaced or removed while any account is saved, and the login compares the client again after the browser step.

## Setting up an own client

Without any client, `ocx colab setup` prints these steps:

1. Open Google's [Personal mode](https://console.cloud.google.com/auth/overview/personal) with the Google account whose Colab plan is to be used, and create a new project. Choose the application type "Desktop app" and download the JSON file in the last window.
2. Enable the [Colab API](https://console.cloud.google.com/apis/library/colaboratory.googleapis.com) in the same project.
3. Import the file with `ocx colab setup <client-file.json>`, then sign in with `ocx login google-colab`.

In Personal mode only the account that created the client can sign in. It needs no verification and no publishing, and the sign-in does not end after 7 days. An "External" project left in "Testing" ends it after 7 days and cannot be switched to Personal mode. When Google says that the app is only for its organization (`org_internal`), the project's Audience is "Internal": set it to "External" and add the account as a test user, or create the client in Personal mode.

The file holds a client secret. Its text never belongs in a chat, including one with an AI agent; the import needs only the path.

## Settings file

- `src/colab/state.ts` keeps `colab.json` in the OpenCodex home: the id and secret of an imported client, `agentAccess` (on by default: signing in is the consent) and optional `limits` (none by default). The file is written atomically with owner-only permissions, which every read repairs; like `auth.json` it is not encrypted. `ocx doctor` checks it on Windows.
- An import accepts only a client file with an `installed` section and ignores every address in it.
- A damaged file is an error, also when a built-in client exists. It is never read as the defaults, which would turn a switched-off `agentAccess` back on or swap the client.
- A file that cannot be opened or written has an error of its own. Only a damaged file comes with the advice to move it away, because that advice discards the client and the switch.

## Status and commands

- `src/colab/google-api.ts` calls `https://colaboratory.googleapis.com/v1beta` only, follows no redirect, asks for a token per call, and renews once after a 401. Failures become a `ColabApiError` with a closed code and fixed text. A disabled API carries the link that enables it, accepted only when it is a Google Cloud console page of that API.
- `src/colab/status.ts` builds the one projection that `GET /api/colab` and `ocx colab status` share: the client in use (`imported`, `built_in` or `none`), sign-in state, plan, hardware and at most one problem. It contains no token and no secret, and the email follows `privacy.maskEmails`.
- The same projection lists the runtimes OpenCodex created, its jobs without their output, and `otherRuntimes`: how many runtimes of the account it did not create. Nothing else is said about those. `savedAccountRuntimes` has the runtimes of the saved accounts that are not in use, each with the alias or address of its account. It is for the user, who may want to stop one, and `mcp-results.ts` does not pass it on.
- The runtimes and jobs are listed also while `colab.json` or the ledger is damaged, next to the problem, so that the user can stop them.
- `src/server/management/colab-routes.ts` serves `GET /api/colab`, `PUT` and `DELETE /api/colab/client`, `PUT /api/colab/settings`, and the routes for runtimes, jobs and files below. `src/server/management-api.ts` imports it on request. Sign-in, cancel and sign-out use the shared `/api/oauth/*` routes.
- `src/cli/colab.ts` serves `ocx colab setup` and `ocx colab status`. The status, a switch of the account, an import and a removal go through the running proxy; the command uses the same files itself when none runs, when this machine is a hub client or a Remote Link Child whose listener serves no management, or when the proxy predates these routes (`viaProxy` in `src/cli/colab-shared.ts`). These are the files `ocx login google-colab` uses on the same machine. `ocx colab setup` without a file only reads which client this process would sign in with. Signing in and out are `ocx login google-colab` and `ocx logout google-colab`. No error of `ocx colab` repeats an argument, because the content of a client file can be passed by mistake.

## Runtimes

A runtime uses the user's plan as long as it exists, so every way to lose sight of one is closed.

- `src/colab/ledger.ts` keeps `colab-runtimes.json` in the OpenCodex home. A row is written before Google is asked for the runtime and goes only after Google confirmed the deletion or said that there is no such runtime. It names the runtime (`ocx-` and 12 hexadecimal digits), the account as a digest, the process that looks after it, and the hardware. It holds no token and no address. The file disappears with its last row, and a damaged one is an error, never an empty list.
- A file that cannot be read leaves no runtime running. Without the ledger a process goes on with the runtimes it started itself, and without `colab.json` with the last limits it read; the log says so once. When a row is gone, the owner asks Google: the runtime was stopped, or it gets its row back because the user moved a damaged ledger away.
- OpenCodex stops only what has a row. Anything else belongs to the user, or to OpenCodex on another machine, and is counted only.
- `src/colab/runtimes.ts` repeats a creation with the same runtime and request ID after a missing answer or `DEADLINE_EXCEEDED`, so Google never makes a second one. After 15 minutes it gives up, also when Google goes on saying that the creation is not finished, and deletes the runtime should it appear. "No such runtime" is believed for a runtime that Google never confirmed only 20 minutes after it was asked for.
- Google refuses a creation with one sentence that fits three reasons: no free machine, too many active runtimes, or no paid units left. `no_capacity` names all three with what to do.
- A runtime goes back after `idleMinutes` (1 to 720, 30 by default, chosen by the agent) without a job or a file transfer, counted from the end of the last one; after a job with `releaseAfter`; on request; when the user's `maxRuntimeMinutes` is over; and when the proxy stops (`src/lib/optional-shutdown-hooks.ts`). A deletion that failed is tried again after 15 seconds and then less and less often, up to every 30 minutes, at once after a new sign-in, and no more after 7 days, because Colab ends a runtime within about a day. A stopping proxy and a sign-out repeat it every second as long as they have time, and name what is left.
- Code without a named runtime goes to one with that hardware that runs no code: first the one its client started or uploaded to after its last run, then the one of its last run. A run with `releaseAfter` or `idleMinutes` ends a runtime early, so it takes only one that no other client has used, or a new one, and `idleMinutes` never shortens the time of a runtime that was not named. `clients` of a runtime holds who used it. A start or a transfer without a client ID counts as somebody else's.
- Several OpenCodex processes share the ledger. Each uses only its own runtimes and shows those of the others as `unknown`, but any of them can stop any. One that is still being created gets `stopWanted` in its row, and its owner stops it. A process deletes the runtimes of one that is gone (`src/lib/process-holder.mjs`). `src/server/background-lifecycle.ts` starts that at a server start, and only when the ledger exists (`src/lib/colab-ledger-path.ts`), so the feature stays unloaded otherwise.
- `endSignIn` on the login-only entry gives back every runtime of an account while its credential still works: before a sign-out through the route or `ocx logout`, and before the account is removed. `ocx logout` lets the running proxy do that, and works in its own process only when none runs. It waits up to 15 seconds for Google, and looks at the ledger again before the credential goes, because another process can start one meanwhile. What is not confirmed keeps its row and is named in a warning, and the next sign-in to that account (`signedIn`) deletes it. Signing in to a saved account again keeps the runtimes.
- A runtime belongs to the account that started it, and every request about it uses that account's token. With another one Google answers "no such runtime", and OpenCodex would forget a runtime that is still there. After a switch its jobs and begun file transfers finish and stay readable, and idle release, limits, clean-up and shutdown go on for it. New work goes to the account in use only. `maxRuntimes` counts per account.

## Jobs

- `src/colab/jobs.ts` runs code apart from the request that asked for it. A caller waits up to `waitMs` (45 seconds by default, at most 240) and asks again. Its leaving stops nothing. At most 64 jobs are kept, finished ones for 30 minutes, all in memory only.
- `src/colab/google-mcp.ts` is the client of Google's MCP server, which is the only way to run code. Google ends a call after 600 seconds by its own description, and after 300 seconds with HTTP 502 and an HTML page in practice, and lets the same session and execution ID attach again. The same repetition after a result would run the code a second time. So the module reads the answer itself: a call that ended without any part of an answer, or with a page of a server on the way, is repeated; one that broke inside the answer is reported as `answer_lost`, and `ABORTED` as `session_lost`. The SDK's own time limit is out of reach, because it would cancel the code at Google.
- A failed tool call is often one sentence without a code. `src/colab/google-api.ts` knows the sentences of Google's services and takes nothing but the status from them; a quota sentence also holds the project number. An error it does not know ends the job without a repetition, and the text says that the code may have run. What REST can do goes through REST, which has codes.
- Google takes a few runs per minute and user. A run over that has not started, so it is sent again after 5, 10, 20, 40 and then every 60 seconds, for 10 minutes, and the job's phase is `waiting_for_quota`. Nothing else may spend a run.
- Google is told to stop code only for a cancel or the job's own `jobMinutes`. When no call is open to cancel, the session is closed instead, which also drops its variables.
- Every client ID has a session of its own on each runtime; a named one is shared on purpose. Calls of one session wait for each other here, not at Google, so a cancel reaches only its own code. A named session that is open but was not opened by OpenCodex is refused.
- `src/colab/output.ts` shows output as a terminal would, bounds it and says how much is missing.

## Files of a runtime

`src/colab/files.ts` moves one part of up to 16 MiB per request between the management route and the address Google returns for the runtime. The token for that address stays in memory, goes to that https origin only and never follows a redirect. The routes take and return bytes and open no local file. The parts of an upload are collected in `.ocx-upload-<digest>` beside the target, which they replace with the last part, so one that breaks off leaves the file that was there. `src/server/management-api.ts` refuses every other management body over 2 MiB; a file part and the code of a run are read up to their own limits of 16 and 4 MiB.

| Route | Purpose |
| --- | --- |
| `POST /api/colab/runtimes`, `DELETE /api/colab/runtimes/{id}` | start and stop a runtime |
| `POST /api/colab/run`, `POST /api/colab/jobs/{id}` | run code; wait for a job or cancel it |
| `PUT` and `GET /api/colab/runtimes/{id}/files` | write and read a part of a file |

With `agentAccess` off every one of them answers `agent_access_off`, except stopping a runtime and cancelling a job. `src/colab/errors.ts` holds the refusals and maps every error of the feature to its code, text and HTTP status.

## Tools for coding agents

`ocx colab mcp` serves seven tools over stdio: `colab_status`, `colab_run`, `colab_job`, `colab_start_runtime`, `colab_upload`, `colab_download` and `colab_stop_runtime`. The user's consent is the sign-in; after it the agent chooses hardware, runtimes, sessions, lifetime and files itself. The tool descriptions in `src/colab/mcp-server.ts` give it what it needs for that and set no limit of their own.

- The process holds no Google credential. `src/colab/mcp-proxy.ts` finds the running proxy like every other command and passes on only a refusal's code, its fixed text and a Google Cloud console link. `src/colab/mcp-results.ts` copies the answers field by field, so no account, project number, address or token reaches an agent. The link that enables the API goes out without its project parameter; `ocx colab status` and the card show the whole one.
- The answers are written for an agent that sees nothing else: an unfinished job says what it waits for and that the code must not be sent again, `code_error` comes before the output because such a job is still `done`, and a run says when it did not land on the runtime of the last one, whose variables and files are missing there. `colab_status` tells the agent's own jobs from those of others.
- One call waits 45 seconds, because many clients end a tool call after 60. Clients whose entry sets a long timeout wait up to 240 seconds through `OCX_COLAB_MCP_WAIT_MS`. A job that goes on answers `in_progress` with `next_call_arguments` for `colab_job`. A client that cancels or times out only stops waiting; `action: "cancel"` is the one way to cancel a job.
- A process knows its own jobs by the `client` ID that came with the request, also when the answer to `colab_run` never arrived. It then says that the code may be running and to look before sending it again.
- `ocx colab agents on` and `off` change `agentAccess` through the running proxy, or in `colab.json` itself when none runs; without a value the command also lists the state of every client. `ocx colab stop` stops one runtime or all that OpenCodex created, and needs the running proxy, which owns them. The command, the status and the card also cover the runtimes of saved accounts that are not in use (`savedAccountRuntimes`); the tools never get that field.
- Each process has a random `client` ID, which gives its agent sessions of its own on a runtime shared with another agent. It goes with every run, start, upload and download, so that the proxy knows who prepared or shares a runtime.
- Uploads and downloads run in this process as jobs called `transfer-...` and end with it. `src/colab/mcp-transfers.ts` moves one part of at most 16 MiB at a time. An upload that is cancelled or gets no answer says that the runtime does not have the new file.

## Local files

`src/colab/local-files.ts` is the only code that opens a path an agent names; the proxy never does.

- Allowed are the `--root` folders; without them the folders the client offers as MCP roots; without those the working directory, unless that is a drive root, the home folder or inside the OpenCodex home. The OpenCodex home stays closed also inside an allowed folder, because it holds the sign-ins.
- A path is resolved to its real place before it is compared, so neither a symbolic link nor a junction leads out. After opening, the open file is compared with that place again. On Windows a network path outside the allowed folders is refused before it is looked at, because looking already signs in to that computer.
- A download is written to a temporary file in the target folder and takes its name in one step when it is complete. An existing file is kept unless the agent sets `overwrite`. A process that is ended hard leaves its temporary file behind; the next download into that folder removes those that rested longer than two parts may take.
- On Windows a download refuses a name that most programs could not open again: a device name, one with a dot or a space at the end, or one with a character that Windows reserves.

## Connected clients

- `src/integrations/mcp-client-config.ts` holds where each client keeps its MCP servers and what an entry looks like there. The Advisor uses the same module.
- `src/colab/client-connect.ts` registers `opencodex-colab` for the Advisor's clients and for Codex, only when the user connects a client. `colab-client-entries.json` in the OpenCodex home records the entry before it is written. An entry is ours while it starts the server as recorded: same command, arguments and variables. What the client keeps in it, such as approved tools, a switch or Codex's tables below it, survives a renewal and goes with a removal. Any other entry of the name is refused with its file unchanged. The first edit of a file keeps one copy in `colab-client-backups/`.
- `src/colab/client-entry-files.ts` makes the edits as text, for JSON with `src/colab/json-text-edit.ts`. Everything around the entry stays byte for byte, and the edit is refused when parsing shows any other difference. In Codex's `config.toml` a new entry is one table at the end. Codex's file is written under the lock of `src/codex/config-write-lock.ts`, and every file only while it still holds what was read.
- Moving an installation leaves an entry with the old path: its state is `outdated`, and connecting again renews it. Signing out removes no entry. `ocx uninstall` removes every recorded one before it deletes the records, and stops there when a client refuses.
- `src/server/management/colab-client-routes.ts` serves `GET /api/colab/clients` and `PUT` and `DELETE /api/colab/clients/{client}` for the dashboard. `src/cli/colab-clients.ts` does the same work in the command's own process, so that `CODEX_HOME` and similar variables of the terminal count. It also asks once, after the first sign-in in a terminal, whether to connect the clients found; an agent or a script only gets the hint.

## Dashboard card

`gui/src/components/google-colab/` is the card on the Providers page. It uses the routes above and the shared `/api/oauth/*` routes, and `GET /api/colab` drives it.

- `entry.tsx` is the only part the page always has. It reads `GET /api/oauth/status?provider=google-colab`, which asks Google nothing and answers 400 on a proxy without the feature. The rest loads when the card is opened, so a user who never opens it causes no Colab request.
- Colab has no provider row, so the page passes the card to `ProviderWorkspaceShell` as `signInOnly`: a row in a group of its own at the end of the list, shown while an account is saved or the card is open. Under Add provider it is always listed among the accounts. A provider that the user named `google-colab` keeps its own row and page, and the card is not shown until it has another name.
- The state of a browser sign-in is the proxy's own. It goes on when the user leaves the page and shows again on return.
- Only a click switches the account. Adding one sends no switch, and no text suggests another account.
- The text of a client file goes from the file picker to `PUT /api/colab/client` and is neither kept nor shown.
- The open card repeats `GET /api/colab` every 30 seconds, and every 8 seconds while a job runs or a runtime starts or stops, because each read asks Google three things.

## Verification

- `tests/routing/login-only-provider.test.ts` covers the refusal of a hand-written row and the startup boundary: the core files reach `src/colab/` through no static import.
- `tests/oauth/oauth-google-client.test.ts` covers the client order and a second, made-up service.
- `tests/oauth/oauth-google-colab-login.test.ts`, `tests/config/colab-state.test.ts`, `tests/server/colab-routes.test.ts` and `tests/cli/cli-colab.test.ts` run against a pretend Google (`tests/helpers/google-colab-fixture.ts`) whose credentials share one marker word that no output may contain. No test signs in to Google.
- `tests/server/colab-jobs.test.ts`, `tests/server/colab-runtimes.test.ts` and `tests/server/colab-files.test.ts` go through the management routes to a pretend Colab with a fake clock (`tests/helpers/google-colab-server.ts`). It starts code by Google's rules, so a test sees code that ran twice, and it cuts calls after 300 seconds, fails with bare sentences and can limit the runs per minute, as the live service did on 2026-12-24. Every answer, log line and ledger is searched for the marker word.
- `tests/server/colab-accounts.test.ts` and `tests/cli/cli-colab-accounts.test.ts` save two accounts. The pretend Colab hides a runtime from every account but the one that made it.
- `tests/cli/cli-colab-mcp.test.ts` starts the real `ocx colab mcp` and talks to it over stdio, with a stand-in for the proxy's routes (`tests/helpers/colab-route-stand-in.ts`). `tests/lib/colab-local-files.test.ts` covers folders, links and broken transfers.
- `tests/e2e-style/colab-end-to-end.test.ts` runs a real proxy, two real `ocx colab mcp` processes and the real commands in one temporary home, in about 80 seconds. `tests/helpers/colab-world.ts` serves the pretend Colab to them, and `tests/helpers/google-redirect-preload.ts` sends their requests for Google there and refuses every other address, so product code needs no way to change Google's address.
- `tests/clients/colab-client-connect.test.ts` and `tests/server/colab-client-routes.test.ts` connect clients in temporary homes only.
- `gui/tests/google-colab-card.test.tsx` uses the card on the real Providers page with a stand-in for the routes.
