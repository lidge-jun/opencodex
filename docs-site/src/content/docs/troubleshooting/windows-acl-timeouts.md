---
title: Windows File Permissions
description: How file writes recover after a temporary icacls stall, what to do when security software blocks icacls, and how to repair a private file that cannot be opened.
---

On Windows, opencodex uses `icacls` to protect temporary files before writing
configuration, credentials, or cached state. If permission hardening fails, the
write fails and the previous destination stays in place.

A temporary `icacls` timeout does not require a proxy restart to recover. A later
atomic write to the same destination may make one recovery attempt. If that
attempt also times out, further writes to that destination are refused until
five minutes after the recovery attempt started. The next write can then try
hardening again; recovery happens when a write is requested, without a timer.

If an earlier `icacls` process has outlived its caller's timeout belt and has not
yet been reaped, writes to the same destination are refused, including after
the five-minute window. These refusals return promptly and preserve the next
recovery attempt. Healthy overlapping writes can proceed, including while an
earlier write is hardening its temporary file or waiting to rename it.

Every recovery attempt must complete permission hardening before publishing the
file. Permission-denied errors remain failures and do not trigger an automatic
retry. Cleanup of a failed write does not consume the next write's recovery
attempt. Other file destinations have independent timeout tracking.

If launching `icacls` is slow, you can set
`OPENCODEX_ACL_BATCH_RESTRICTIONS=1` in the environment of the process
that runs opencodex. This experimental option keeps the owner grant first,
then uses one command to remove inheritance and broad group grants for private
files and directories. A failed combined command fails the hardening attempt,
including when it cannot identify which part failed. Remove the setting to
use the default three-command sequence. Elevated staging keeps its separate
permission sequence.

## Security software blocks icacls

OpenCodex does not start when it cannot protect its private files. If antivirus or endpoint
protection stops `icacls.exe`, the error has the code `EICACLS` and says that `icacls.exe` was
stopped before it could finish. `exitCode` is 255 if it was ended, and `null` if Windows refused to
start it. To check, run this in PowerShell:

```powershell
& "$([Environment]::SystemDirectory)\icacls.exe" /?; $LASTEXITCODE
```

A working `icacls` prints its help. A blocked one can end without any output and with the exit code
`-1`, or PowerShell reports that it could not run `icacls.exe`, for example because access is denied.
The number after such a refusal belongs to an earlier program. In both cases, look for the block in
the log of your security software and allow `C:\Windows\System32\icacls.exe` there. An exception for
OpenCodex or `bun.exe` alone may not be enough, because the block can apply to `icacls.exe` itself.

## A private file cannot be opened

OpenCodex keeps its private files readable only for your Windows account. It sets the permissions
of a folder and of the files in it one after another, checks the result and repeats the step once.
If the result is still wrong, a required write fails and reports `EACLVERIFY`.

A private file can still end up without any permissions. Windows then refuses to open or delete it,
although it belongs to you. Signs are:

- A request for the native main account answers with 503 and `NATIVE_MAIN_CLAIM_UNAVAILABLE`, and
  the message says that Windows refuses access to a lock file in the Codex home.
- `service.log` has a line with `native main claim unavailable` and `repair=`.

OpenCodex repairs such a file when it needs it. You do not have to restart the proxy, the content
stays unchanged, and administrator rights are not required. If a file is still refused, run:

```powershell
ocx doctor
```

The **Private files** section repairs what it can. For every other file it gives the reason and the
command that helps:

| Reason | What to do |
| --- | --- |
| The file belongs to the Administrators group | Open a terminal with **Run as administrator** and run `ocx doctor` there once |
| The file belongs to another Windows account | Run `takeown /F "<file>"` in a terminal opened with **Run as administrator**, then `ocx doctor` again |
| The file is a link or has a second name | Remove the link, then run `ocx doctor` again |
| The permission list has entries, but none of them lets your account read the file | Run `icacls "<file>" /reset` to give it the permissions of its folder |

OpenCodex never asks for administrator rights for this repair. In the Codex home it touches only the
two lock files it creates there, never the `auth.json` of Codex.
