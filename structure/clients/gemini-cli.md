# Gemini CLI Client Integration

Gemini CLI follows the shared [client-integration ownership contract](integrations.md); this page records only what is specific to it.
Checked against `@google/gemini-cli` 0.74.1.

## What is written

Gemini CLI has no provider list. It reads its endpoint from the environment, and uses it only in the API-key sign-in mode. The
connection is three values in two files of `~/.gemini`, or of `.gemini` under `GEMINI_CLI_HOME`:

| File | Path in the managed document | Value |
| --- | --- | --- |
| `.env` | `env.GOOGLE_GEMINI_BASE_URL` | The proxy's root. The Google GenAI SDK adds `/v1beta` |
| `.env` | `env.GEMINI_API_KEY` | `LOOPBACK_API_KEY_PLACEHOLDER`, unless the user has a key there |
| `settings.json` | `settings.security.auth.selectedType` | `gemini-api-key`, unless it already is |

A key or a sign-in mode that already serves is the user's: it is neither written nor owned, and disconnect leaves it. Another
sign-in mode or endpoint is a conflict that only an explicit overwrite replaces. That is the state even before the first connection,
for example with a Google sign-in: `conflict` means that connecting would replace a value somebody else wrote, and it is the state
that offers Replace. The model is the one the user starts the CLI
with, such as `gemini -m <provider>/<model>`, so there is no catalog to write. The client still takes part in the catalog refresh,
because the endpoint moves with the port.

Detection looks for `tmp`, which Gemini CLI creates on its first run. Antigravity keeps files in `~/.gemini` too, so that directory
alone says nothing.

## Two files as one target

`src/integrations/gemini-cli-io.ts` shows both files to the planner, the writer, the journal and recovery as one text at the path of
`.env` (`src/integrations/gemini-cli-document.ts`), whose lock covers both. Each file is changed in place:
`src/integrations/dotenv-source.ts` replaces single lines, and `src/integrations/json-source.ts` single members. A file that only our values
created is removed with them. That matters for `.env`, because an empty one would hide `~/.env`.

Together the two files, as that text, have the size limit one file has for other clients. The pending file holds the text twice and
escapes it again, and recovery reads only up to a limit made for that size.

A write replaces `.env` first, compares each file again right before it is replaced or removed, and checks that a file the change
leaves alone still holds the text it knows. When a step fails, the first file is put back as long as nobody changed it since, and
the next change settles what is left. What a crash between the two leaves is settled by [Integration Crash
Recovery](integration-recovery.md#gemini-cli).

## Settings the user changes while connected

The three values are single settings, so ownership holds a fingerprint for each (`fragmentFingerprints`, `src/integrations/ownership-policy.ts`).
A value the user changed or deleted is theirs. An explicit overwrite replaces the endpoint and the sign-in mode, and still leaves a
key they entered, because it serves as well as ours. The state is `conflict` with `canDisconnect`, apply refuses, and disconnect takes out only the
values that are still ours. When none is left, it gives up the ownership and writes no file. With all three deleted the state is
`off`, and disconnect and uninstall still give up the ownership. An undo gives back the ownership
disconnect still had, never of a value the user had changed.

## When apply refuses

- The listener needs an admission key. Gemini CLI would send only the placeholder.
- The sign-in mode the organisation's settings select or enforce is another one, or their file cannot be read. A mode the user
  enforces does not take back the one the organisation selects.
  `geminiCliSystemSettingsPaths` in `src/clients/config-export/gemini-cli.ts` resolves them as Gemini CLI does.
- There is no `~/.gemini/.env` and `~/.env` holds variables. Gemini CLI reads the first of the two it finds, so creating ours would
  hide them. The message names both files.

Disconnect and undo never ask these questions. Gemini CLI prefers a `.env` in the project it is started in and ignores the sign-in
mode in a folder it does not trust. Neither can be seen from here, and the [public guide](../../docs-site/src/content/docs/guides/integrations.md) says so.

`tests/clients/gemini-cli-client.test.ts` covers this contract, and `tests/integrations/gemini-cli-crash-recovery.test.ts` the crashes.
