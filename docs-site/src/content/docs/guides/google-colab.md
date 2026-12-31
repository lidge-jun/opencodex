---
title: "Google Colab"
description: Let coding agents run code on the CPUs, GPUs and TPUs of your own Google Colab plan.
---

With Google Colab connected, coding agents such as Codex and Claude Code can run code on Google's
machines instead of your computer: long tests, builds, data work, or anything that needs a GPU or
a TPU. It uses the plan of the Google account you sign in with, free or paid.

Colab adds no models. The name `google-colab` is reserved for this integration.

Agent access starts **off**. Signing in saves the account. To allow agents to use it, set any
limits under **Advanced** and turn on **Let agents use Colab** or run `ocx colab agents on`.
While it is on, anyone with access to the proxy's management API can start work on the selected
account even without a connected coding client.
Connecting a client installs its MCP tools. Disconnecting it leaves the access setting unchanged.
To block new work, turn off **Let agents use Colab** or run `ocx colab agents off`.

## Set up

Everything here is also on one page of the dashboard: **Providers > Add Provider > Accounts >
Google Colab**. Once an account is saved, Google Colab has its own row in the provider list.

Colab's API needs a Google client of your own. You make it once:

1. Open Google's [Personal mode](https://console.cloud.google.com/auth/overview/personal) with the
   Google account whose Colab plan you want to use, and create a new project. Choose the
   application type **Desktop app** and download the JSON file in the last window. Google shows the
   full secret only there.
2. Turn on the [Colab API](https://console.cloud.google.com/apis/library/colaboratory.googleapis.com)
   in the same project.
3. Choose the file in the dashboard or import it in your own terminal on the proxy computer.
   Only you can import or remove a Google client. If the CLI cannot verify the proxy, use the dashboard.

   ```bash
   ocx colab setup <client-json-path>
   ```

4. Sign in, in the dashboard or with:

   ```bash
   ocx login google-colab
   ```

The file holds a secret. Never paste its text into a chat, including one with an AI agent.

### Google refuses the sign-in

- **"Only for its organization" (`org_internal`).** The project belongs to an organization. Open
  [Audience](https://console.cloud.google.com/auth/audience) in the same project, set it to
  **External** and add your account as a test user. Google then ends the sign-in after 7 days, and
  you sign in again. A new project in Personal mode has no such limit.
- **Another account than the one that made the client.** A Personal mode client lets in only the
  account that created it. See [Several accounts](#several-accounts).

If the status says that the Colab API is off, turn it on with the link shown there and wait a few
minutes.

## Several accounts

You can save several Google accounts. One is in use, and only you change that:

- **Add account** in the dashboard, or `ocx login google-colab` again, saves another account. The
  one in use stays in use.
- **Use** in the dashboard switches with one click. In a terminal, `ocx colab accounts` lists the
  saved accounts and `ocx colab use <number>` switches. The CLI reports runtimes left in the account
  that was active when the switch took effect. With an older proxy it may only confirm your selection
  and return `changed: null` in JSON.

OpenCodex does not switch accounts at a limit or when a sign-in expires. Colab prohibits using
multiple accounts to get around its limits. If signing out automatically selects another saved
account, OpenCodex pauses agent access before switching. Check the selected account and turn
**Let agents use Colab** back on when you want to use it.

New work uses the selected account. Jobs already running in another account can finish there.
To cancel one, select its account first. A transfer already in progress can continue with its
next verified part. You can stop OpenCodex runtimes across saved accounts from the dashboard or
by running `ocx colab stop` in your own terminal.

All saved accounts use the same client file, so the client has to admit each of them. For that, use
the client file of an **External** app that lists every account as a test user. Those sign-ins end
after 7 days. To replace the client file, remove the saved accounts first.

## Connect your coding clients

Agents get the Colab tools in the clients you connect. Select **Connect** beside a client in the
dashboard, or name it in a terminal:

```bash
ocx colab connect codex
```

Without a name, `ocx colab connect` connects every client found on this computer.

Codex, Claude Code, OpenCode, Cline CLI, WorkBuddy, Qoder and Command Code are supported. Restart
the client or open a new session afterwards, and allow `opencodex-colab` if the client asks.
OpenCodex adds one entry to the client's settings and changes or removes only that entry.
Use the dashboard or your own terminal to connect or disconnect clients and change their folders.
If two clients use the same settings file, disconnecting one leaves the shared entry in place.
To remove it, disconnect the last client that uses the file. Turn off agent access to pause new work.
If OpenCodex cannot read a client's settings, repair the file and retry the disconnect.
If a settings folder moves, reconnect the client. If the move is interrupted, correct any file
error and retry the connection so OpenCodex can finish cleaning up the old entry.

To remove just the Codex connection, run this separately.

```bash
ocx colab disconnect codex
```

## What agents can do

An agent sees your plan and the hardware it includes, starts a runtime, runs Python code on it,
follows long jobs, copies files between the project folder and the runtime, and stops the runtime.
It chooses the hardware and the running time itself.

If a connection breaks after submission, OpenCodex checks the job without sending the code again.
If it reports `run_unclear`, check the job and its outputs before deciding whether to repeat it.
A failed file replacement can leave both copies in the runtime. Check the names in the error
before moving or removing either copy. If an upload ends without a readable confirmation,
check the remote file before trying again.

An agent can stop runtimes that OpenCodex started in the account currently in use. Your own
notebooks appear only as a count. You can still stop a runtime in another saved account from the dashboard.

Signing in again keeps the saved access setting and limits.
Use the dashboard to change limits. To resume access or stop a runtime in a different saved
account, use the dashboard or run the command in your own terminal on the proxy computer.
If the CLI cannot verify the local proxy, use the dashboard.

To pause access without signing out, turn off **Let agents use Colab** or run `ocx colab agents off`.
While access is off, OpenCodex blocks runtime requests and queued code that it has yet to send.
Work already submitted can continue. Cancel it or stop the runtime if necessary.
Agents can still cancel jobs and stop runtimes in the selected account. OpenCodex withholds job
output while access is off. Agents can check the progress of file transfers they already started.
The MCP server checks access before reading local files or preparing a download. Before creating
or replacing the destination, it confirms that access is still on and the original account is
still signed in. If a switch is in progress, OpenCodex waits up to one second for the account
update to finish. It checks the original sign-in again once without downloading the file again.
If the account stays busy, the download stops. A second change during the check or
a change to the access settings can cancel the save. Removing the original sign-in invalidates
a pending save, even if you add the account again. A file operation already submitted to the operating
system, including a copy, can finish. Folders created during preparation remain. If the proxy
does not support these checks, update OpenCodex and restart the proxy and MCP client.

### Recover your settings

If `colab.json` is missing or damaged while you are signed in, restore a valid copy with your
settings. If you have to start over, follow these steps in your own terminal and the dashboard.

1. In the dashboard, remove **inactive saved accounts first**. Sign out of the active account
   last with `ocx logout google-colab`. With damaged settings, OpenCodex cannot safely pause
   access before an automatic account switch. Check unconfirmed stops in **Manage sessions**
   in Colab. Only after signing out, move the damaged file aside. Skip this step for a missing file.
2. Run `ocx colab agents off` so agents cannot start work during recovery.
3. If you imported a Google client, import it again with `ocx colab setup <client-json-path>`.
   Use the original Desktop app JSON file.
4. Sign in with `ocx login google-colab`. Restore your limits under **Advanced** in the dashboard.
   Check the limits and the selected account before turning access back on, if you want it.

## What it costs

Everything counts toward your Colab plan. A CPU runtime uses the least. On a paid plan, stronger
GPUs and TPUs use compute units faster. A runtime uses the plan for as long as it exists, also when
no code runs on it.

OpenCodex asks Google to release a runtime after 30 idle minutes, unless the agent requested
another interval. It also requests release at shutdown. If Google does not confirm, the runtime
may still consume compute units. Check **Manage sessions** in Colab.

To stop one runtime, select it in the dashboard or use `ocx colab stop <runtime-id>`.
In your own terminal, `ocx colab stop` without an ID requests a stop for **all tracked runtimes
across saved accounts**. This can end jobs still running on them.

Under **Advanced**, you can limit how long a runtime lasts and how many can run at once per
account. The count includes only runtimes tracked by this OpenCodex home. Runtimes started in
Colab itself or through another OpenCodex home can still use compute units. Switching accounts
leaves the previous account's runtimes running and applies the limit separately to the new one.
An unconfirmed stop still counts toward that account's limit. Before submission, the connection
and kernel handshake share a ten-minute deadline. A timeout releases the session for the next
job. Once the kernel has been sent the code, that deadline no longer applies.

## Privacy

- Code and files that agents send go to a Colab runtime in your Google account. By default,
  agents can copy files in the project folders reported by the client, or in the working
  directory if the client reports none. A drive root, your home folder and its parents cannot
  become project folders automatically. On Windows, the tools also reject network and device
  paths offered as project folders. OpenCodex always excludes its own settings folder.
  To pin specific folders, use `ocx colab connect <client> --root <folder>`. Reconnecting keeps
  these choices. Avoid moving or replacing folders during transfers.
  On a drive without hard links, such as FAT32 or Google Drive, a new file can be visible while
  the download finishes. If copying fails or you cancel, check the destination before retrying.
  An empty or incomplete file can remain.
- Keep the source file unchanged during a download. If the runtime supplies no strong version
  identifier for a multipart download, OpenCodex reads the file again to check the contents.
  If the check fails, OpenCodex leaves any previous local copy in place.
- Your login and client file stay in the OpenCodex home on this computer. File permissions protect
  them. They are stored without encryption. MCP tools receive no Google credentials, email address
  or project number. When OpenCodex detects an agent-driven CLI, it hides saved account lists and
  limits the status output. An agent with shell access still has your OS account's file permissions.
- OpenCodex asks Google only for your account's identity and address and for access to Colab.

## Remove it

Disconnect the tools and remove every saved Colab account before removing the imported client file.
Signing out asks Google to stop only the runtimes OpenCodex tracks in that account.
It does not stop notebooks you started yourself. If OpenCodex cannot read the runtime
ledger, it blocks new starts. After a restart it may no longer list previously started
runtimes. Check **Manage sessions** in Colab with the account that started them.
Save any results you need first. Switching between saved accounts keeps earlier jobs readable.
Removing an account ends access to its old job results, even if you add it again.
Use the dashboard or your own terminal to sign out, remove a saved account or change a client's
folders. Only you can sign out, even with a single saved account.
A management token alone cannot make these changes. If a new sign-in interrupts removal, OpenCodex
keeps the new sign-in and reports how many runtimes stopped and how many stops are unconfirmed.
Check **Manage sessions** in Colab. Signing in again cannot restart work that already stopped.
While OpenCodex removes a Colab account, other clients sharing the same OpenCodex home may
need to wait for removal to finish before starting a new runtime.

1. Run `ocx colab disconnect` to remove the tools.
2. Check `ocx colab accounts`. With multiple accounts, remove each from the dashboard.
   With one account left, `ocx logout google-colab` signs out that account.
3. Confirm that no accounts remain, then run `ocx colab setup --remove`.

If you sign in again to the account being removed while OpenCodex stops its runtimes, it keeps the
new sign-in and reports a conflict. Check the selected account before signing out again.

If `ocx logout google-colab` exits with code 6 (`cleanupIncomplete`), the account was removed but some
runtimes might still use compute units. Check **Manage sessions** in Colab. Do not repeat the
command. It could sign out another account. To remove multiple accounts, select each in the dashboard.

If OpenCodex closes before you see the warning, check the Google Colab card or run
`ocx colab status`. If OpenCodex cannot read the runtime record, the warning appears even when
the list is empty. It also appears for a pending stop, a missing or replaced registration or a
legacy record without a registration tag. After a failed stop, you can select **Stop** again
once the request finishes. If Google confirmed the stop and the local record could not be
removed, OpenCodex retries the local cleanup. The runtime no longer counts toward the limit
in that process. For an uncertain stop, check **Manage sessions** with the original account.
After seven days OpenCodex can stop retrying automatically. Once the original account is saved
again, find the ID in **Unconfirmed stops** on the Colab card or in `ocx colab status`.
Select **Stop** or run `ocx colab stop <runtime-id>` to request confirmation. Only the operator
can see these cleanup entries and stop them. The warning stays until cleanup is confirmed.

`ocx uninstall` also removes the tools. If it cannot read `colab-client-entries.json` in your
OpenCodex home, repair the file and retry. Deleting it can leave launchers behind.

To take back the permission at Google, remove the app under
[your Google account's connections](https://myaccount.google.com/connections). You can also delete
the project you made in Google Cloud.
