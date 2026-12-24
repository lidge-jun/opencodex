# Google Colab

`src/colab/` is an optional subsystem that uses a Google account's own Colab plan. It holds the sign-in, its settings and a status; it starts no runtime and runs no code. A user who never signs in to Colab executes none of it.

## Login-only provider

- `google-colab` is an entry in `OAUTH_PROVIDERS` (`src/oauth/provider-table.ts`) with `loginOnly: true` and without `providerConfig` or `defaultModel`. `oauthLoginWritesProviderRow` in `src/oauth/index.ts` is the one place that decides whether a login touches `config.providers`; it answers no for `chatgpt` and for every login-only entry.
- `src/providers/login-only.ts` names the login-only ids as pure data, so shared code can ask without loading the feature. A test keeps that list equal to the table.
- The account is a single slot in `auth.json`: a second sign-in replaces the first. There is no pool, rotation or failover, because Colab forbids several accounts used to get around its limits.
- The name is reserved. `providerManagementConfigError` refuses a provider row called `google-colab`, `routeModel` refuses a hand-written one, and `mayResolveModelsOAuth` gives it no token.
- `GET /api/oauth/providers` leaves login-only ids out, because the dashboard and the full `ocx account list` treat every id in it as a provider that brings models. Sign-in, status and sign-out accept them, and `ocx status` lists the sign-in.
- `listLiveOAuthAccountKeys` counts a stored login-only account as live without a config row. Otherwise a settings change during a renewal would drop the mark that asks for a new sign-in.
- The general token resolvers in `src/oauth/index.ts` refuse a login-only account, because their callers take the destination from a config row. `getLoginOnlyAccessSnapshot` is the only way to the token, and `src/colab/google-api.ts` is its only caller.

## Shared Google sign-in

- `src/oauth/google-client.ts` is the Google sign-in for OpenCodex's own Google features: client choice, PKCE, token exchange, renewal, granted-scope check and error codes. A feature passes a `GoogleService`: its provider id, name, scopes, texts and a reader for an imported client. `src/oauth/google-colab.ts` is that description for Colab and the only one today. Google Antigravity does not use it, because its terms tie that sign-in to Google's own app.
- The login uses PKCE, a loopback callback on `127.0.0.1` with a free port, and the scopes `openid` and `email` plus those of the service, which for Colab is `https://www.googleapis.com/auth/colaboratory`. It saves nothing when Google reports a grant that lacks a service scope.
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
- Only the client that issued a token can renew it. An imported client therefore cannot be added, replaced or removed while signed in, and the login compares the client again after the browser step.

## Setting up an own client

Without any client, `ocx colab setup` prints these steps:

1. Open Google's [Personal mode](https://console.cloud.google.com/auth/overview/personal) with the Google account whose Colab plan is to be used, and create a new project. Choose the application type "Desktop app" and download the JSON file in the last window.
2. Enable the [Colab API](https://console.cloud.google.com/apis/library/colaboratory.googleapis.com) in the same project.
3. Import the file with `ocx colab setup <client-file.json>`, then sign in with `ocx login google-colab`.

In Personal mode only the account that created the client can sign in. It needs no verification and no publishing, and the sign-in does not end after 7 days. An "External" project left in "Testing" ends it after 7 days and cannot be switched to Personal mode.

The file holds a client secret. Its text never belongs in a chat, including one with an AI agent; the import needs only the path.

## Settings file

- `src/colab/state.ts` keeps `colab.json` in the OpenCodex home: the id and secret of an imported client, `agentAccess` (on by default: signing in is the consent) and optional `limits` (none by default). The file is written atomically with owner-only permissions, which every read repairs; like `auth.json` it is not encrypted. `ocx doctor` checks it on Windows.
- An import accepts only a client file with an `installed` section and ignores every address in it.
- A damaged file is an error, also when a built-in client exists. It is never read as the defaults, which would turn a switched-off `agentAccess` back on or swap the client.
- A file that cannot be opened or written has an error of its own. Only a damaged file comes with the advice to move it away, because that advice discards the client and the switch.

## Status and commands

- `src/colab/google-api.ts` calls `https://colaboratory.googleapis.com/v1beta` only, follows no redirect, asks for a token per call, and renews once after a 401. Failures become a `ColabApiError` with a closed code and fixed text. A disabled API carries the link that enables it, accepted only when it is a Google Cloud console page of that API.
- `src/colab/status.ts` builds the one projection that `GET /api/colab` and `ocx colab status` share: the client in use (`imported`, `built_in` or `none`), sign-in state, plan, hardware and at most one problem. It contains no token and no secret, and the email follows `privacy.maskEmails`.
- `src/server/management/colab-routes.ts` serves `GET /api/colab` and `PUT` and `DELETE /api/colab/client`. `src/server/management-api.ts` imports it on request. Sign-in, cancel and sign-out use the shared `/api/oauth/*` routes.
- `src/cli/colab.ts` serves `ocx colab setup` and `ocx colab status`. The status, an import and a removal go through the running proxy; the command uses the same files itself when none runs, when this machine is a hub client or a Remote Link Child whose listener serves no management, or when the proxy answers 404 because it predates these routes. These are the files `ocx login google-colab` uses on the same machine. `ocx colab setup` without a file only reads which client this process would sign in with. Signing in and out are `ocx login google-colab` and `ocx logout google-colab`. No error of `ocx colab` repeats an argument, because the content of a client file can be passed by mistake.

## Verification

- `tests/routing/login-only-provider.test.ts` covers the refusal of a hand-written row and the startup boundary: the core files reach `src/colab/` through no static import.
- `tests/oauth/oauth-google-client.test.ts` covers the client order and a second, made-up service.
- `tests/oauth/oauth-google-colab-login.test.ts`, `tests/config/colab-state.test.ts`, `tests/server/colab-routes.test.ts` and `tests/cli/cli-colab.test.ts` run against a pretend Google (`tests/helpers/google-colab-fixture.ts`) whose credentials share one marker word that no output may contain. No test signs in to Google.
