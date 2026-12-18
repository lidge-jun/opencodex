---
title: Windows Startup and Loopback Timeouts
description: How OpenCodex checks ownership when a connection to an unused Windows loopback port times out.
---

On some Windows hosts, a connection to an unused local port such as
`127.0.0.1:10100` can time out. Older OpenCodex versions can refuse startup
with “Proxy ownership is unverified” or “Shared-client owner could not be
verified.” The Task Scheduler service can then retry and exit repeatedly.

Some hosts reject the connection immediately instead, for example with
`connect EACCES ::1:10100` when IPv6 loopback traffic is filtered. OpenCodex
treats that the same way as a timeout.

When a startup connection attempt times out or is denied, OpenCodex can briefly bind the
same address and port exclusively. It also checks for listeners bound to all
addresses in that address family, which can overlap a Windows loopback bind.
Startup continues only after the ownership checks permit it. A busy port, an
inconclusive bind, or evidence of an existing owner can still prevent startup.
`ocx resolve` uses this same Windows loopback bind proof when the Desktop app
checks whether a proxy is already running; if absence still cannot be proven,
the `liveness_unknown` refusal names the unverified endpoint(s) and suggests
starting the proxy manually with `ocx start`.
If the bundled CLI does not answer before the Desktop app's startup deadline, the
failure page says so and suggests choosing Retry or starting the proxy manually the same way.

WSL 2 with mirrored networking (`networkingMode=mirrored`) can time out the
same way on a free `127.0.0.1` port. There Linux and Windows share one set of
ports, so OpenCodex runs the same bind check inside WSL. It reads the mode with
`wslinfo --networking-mode`. In the default NAT mode, Linux and Windows have
separate ports and a Windows proxy cannot be ruled out from WSL, so a timeout
still refuses startup. A port listed in `[experimental] ignoredPorts` in
`.wslconfig` can be bound in WSL while Windows uses it, so the check is skipped
and startup still refuses when the OpenCodex port is listed there, when your
own `.wslconfig` cannot be read or decoded from WSL, or when the check does
not finish in time. Mirrored WSL also exempts TCP port 53 (DNS) by default.
On that port a timeout leaves ownership unknown even with an empty configuration.

A connected client can start on a different explicit `--port` when its own
`OPENCODEX_HOME` has no PID or runtime record and OpenCodex verifies that the
configured-port listener belongs to another home.

Use `ocx service status` and `ocx status` to check the registered service and
the proxy. If startup still reports an ownership conflict, check what owns the
reported port and retry after that owner has stopped or recovered. Keep the PID
record and recovery journal for the next ownership check.

During `ocx service install --scheduler`, a process-list or task-end timeout
includes the time budget. This can happen while Windows PowerShell starts or
Windows gathers ownership information. A Windows access denial is reported
separately. Check the named operation and the Windows account running the
installer before changing permissions.

Some Windows images omit the optional VBScript component. On those images a
fresh Task Scheduler installation uses a JScript launcher for the same hidden
service wrapper. It runs under the signed-in user's existing permissions.
This requires Windows Script Host and the JScript engine to be available.

If the error includes `pid-probe-failed`, Windows may have reused a recorded
PID for a process OpenCodex cannot query. A closed port does not prove
process identity. Do not terminate a process based on the recorded PID alone,
especially if Windows identifies it as a system process.
