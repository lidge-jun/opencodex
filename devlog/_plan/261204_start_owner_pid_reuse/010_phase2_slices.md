# 261204 Phase 2: process identity for every recorded owner, and the follow-ups

Lane ocx-pid-reuse, phase 2. Base `origin/dev` e4d4c077de (#9326). Several small PRs into `dev`, each from fresh
`origin/dev`, each with its own review. Each PR describes what it changes; this file names the slices only.

| Slice | Branch | Change |
|---|---|---|
| A1 | `fix/pid-owner-incarnation` | Recorded lock and record owners carry the owner's process identity (start time and owner scope) and are released only on positive evidence that the PID now names a different process, never because a signal was refused. |
| A2 | `fix/pid-owner-incarnation-2` | The same rule for the remaining owners, and recovery of a pre-#9326 runtime record left by an earlier boot of the same host. |
| B1 | `fix/service-refusal-backoff` | A start refused for a reason no retry can clear exits with a distinct status that systemd, launchd and the Windows wrapper do not restart in a tight loop. |
| B2+B3 | `fix/status-refusal-deb-installer` | `ocx status` and `ocx doctor` name a standing startup refusal; deb installs are recognised by the updater and Home. |
| B4 | `fix/link-child-proxy-readiness` | Home shows a child's proxy readiness separately from its tunnel. |

Windows: the creation-time evidence from #9326 is exercised on a real Windows host only by the manual `dev`
dispatch; PR CI runs no Windows jobs.
