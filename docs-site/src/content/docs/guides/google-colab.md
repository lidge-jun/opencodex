---
title: "Google Colab"
description: Let coding agents run code on the CPUs, GPUs and TPUs of your own Google Colab plan.
---

With Google Colab connected, coding agents such as Codex and Claude Code can run code on Google's
machines instead of your computer: long tests, builds, data work, or anything that needs a GPU or
a TPU. It uses the plan of the Google account you sign in with, free or paid.

Colab is not a model provider. It adds no models and is used only by agents in the clients you
connect. The name `google-colab` is reserved for it, so a provider of your own needs another name.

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
3. Choose the file in the dashboard, or import it in a terminal:

   ```bash
   ocx colab setup <client-file.json>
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
  saved accounts and `ocx colab use <number>` switches.

OpenCodex never switches by itself, not at a limit and not when a sign-in has expired. Colab does
not allow several accounts to be used to get around its limits.

After a switch, new work goes to the account in use. Work that is already running finishes in the
account that started it. The dashboard and `ocx colab status` still list the runtimes of that
account, and you can stop them there or with `ocx colab stop`.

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
before moving or removing either copy.

An agent can stop runtimes that OpenCodex started in the account currently in use. Your own
notebooks appear only as a count. You can still stop a runtime in another saved account from the dashboard.

To pause access without signing out, turn off **Let agents use Colab** or run `ocx colab agents off`.
Agents can still cancel a job or stop a runtime. They receive no job output while access is off.
If `colab.json` is missing or damaged while you are signed in, restore a valid copy with your settings.
To start over instead, sign out of every Colab account first. Then move the damaged file aside if
it exists, configure access and limits again, and sign back in.

## What it costs

Everything counts toward your Colab plan. A CPU runtime uses the least. On a paid plan, stronger
GPUs and TPUs use compute units faster. A runtime uses the plan for as long as it exists, also when
no code runs on it.

OpenCodex therefore gives a runtime back after 30 minutes without work, unless the agent asked for
another time, and when OpenCodex stops. You can stop one at any time in the dashboard or with
`ocx colab stop`.

There are no further limits unless you want them. **Advanced** in the dashboard sets how many
runtimes may exist at the same time and how long one may live.

## Privacy

- The code agents run and the files they copy go to a Colab runtime in your Google account. Agents
  can copy files only from and to the project folder, or the folders you name with
  `ocx colab connect <client> --root <folder>`.
  Reconnecting keeps the selected folders. A new download without overwrite needs a file system
  that supports hard links. Avoid moving or replacing folders during transfers.
- The sign-in and the client file stay on this computer, in the OpenCodex home. They are readable
  only by your user account but not encrypted. Agents never get them, nor your address or project
  number.
- OpenCodex asks Google only for your account's identity and address and for access to Colab.

## Remove it

Disconnect the tools, sign out of the current account and remove the imported client file.
Signing out asks Google to stop only the runtimes OpenCodex created in that account.

```bash
ocx colab disconnect
ocx logout google-colab
ocx colab setup --remove
```

If `ocx logout google-colab` exits with code 6 (`cleanupIncomplete`), the account was removed but some
runtimes might still use compute units. Check **Manage sessions** in Colab. Do not repeat the
command. It could sign out another account. To remove multiple accounts, select each in the dashboard.
`ocx uninstall` takes the tools out of the clients as well.

To take back the permission at Google, remove the app under
[your Google account's connections](https://myaccount.google.com/connections). You can also delete
the project you made in Google Cloud.
