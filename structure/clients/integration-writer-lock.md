# Integration Writer Lock

This document owns the lock every opencodex process takes before it rewrites a client's configuration file.
Which files belong to a client and what a mutation may change is owned by [Client Integrations](integrations.md).

## Two layers

| Layer | Owner | Scope |
| --- | --- | --- |
| In-process flight | `src/integrations/mutation-flight.ts` | One mutation per client in this process. Equal requests join, different ones are busy. |
| Writer lock | `src/integrations/writer-lock.ts` | One transaction per file across the server, the CLI and any other process. |

`src/integrations/writer.ts` takes the writer lock for every client in `src/integrations/registry.ts`. The registry has no
switch for it, so a new client cannot be added without it.

Codex, Claude Code and Grok Build have their own writers, and many of them cannot await. They take the same lock file through
`tryHoldWriterLockSync`, one attempt under the same record, abandonment and takeover rules. `src/codex/config-write-lock.ts`
wraps it for `config.toml` and adds the older `<file>.ocx-write.lock` until 2.102.0.

## Which file is locked

The lock of `<file>` is its sibling `<file>.lock`. A mutation locks, in this order:

1. the resolved config file;
2. the recorded file, or the journaled file for an undo, when it is another file this client may still write (Kilo, ZCode);
3. the client's current store. ZCode locks the store file itself. DSH locks the profile's `package.json`, as DSH does.

Two spellings of one file, for example through a linked home, count as one lock. The list is computed again synchronously
inside the transaction, from the paths the transaction itself uses: ZCode's data root is read from its settings each time. A file that appeared meanwhile is locked first and the confirmation is validated again.

A directory that accepts no new file has no lock, because a commit there fails for the same reason. When the config
directory is missing, an apply into an installed client, and an undo, create it before locking and remove it again when it
stays empty. Without an installed client there is nothing to lock: an apply is refused and a disable finds no document.
When that directory cannot be created, a write that needs it is refused. DSH, MCode, Command Code and Cline declare `restoreRequiresHome`, so an undo never creates their home.

Before each lock file is created or removed, the caller's guarded IO and store are asked again. An Aside account or a
Hermes profile directory that was replaced by a link therefore gets no lock file.

## Lock file

The file is the lock: it is held while it exists. It is a regular file, mode `0600`, created exclusively, holding one line
of JSON:

| Field | Meaning |
| --- | --- |
| `version` | `1`. A reader holds on any higher version. |
| `token` | Random per acquisition. A holder removes only a lock with its own token. |
| `pid` | Holder's process ID. |
| `processStartTime` | OS creation identity from `src/lib/process-holder.mjs`: `linux:<boot_id>:<ticks>`, `darwin:<sec>:<usec>` or `win32:<.NET ticks>`. `null` when unreadable. |
| `pidSpace` | Where the PID was issued: the `ownerScope` digests of `process-holder.mjs`, or `{"unprovable":true}`. |
| `machine` | Digest of the machine ID (`src/integrations/writer-lock-machine.ts`), which stays the same after a restart and is read without starting a program. `null` when unreadable, missing up to 2.100.38. |
| `ownerScope` | What is protected: `integration:<client id>`, or `codex-config` for `config.toml` of Codex and Grok Build. |
| `acquiredAt` | ISO 8601 UTC time, for people. No decision reads it. |

A writer creates a private `<file>.lock.<uuid>.staged` file and hard-links it to the lock name, so readers never see a
partial lock. A file system without hard links gets an exclusive create followed by a read-back. A crash in between can
leave the staged file; nothing reads it as a lock.

DSH takes the same path with its own writer (`@deepseek-ai/dsh-atomic-write`). It writes `<pid>\n`, tests only that the
file exists, and never removes another holder's lock. The path and the exclusive create are therefore fixed, and the bare
PID reader stays for as long as DSH shares the path. Opencodex's own bare PID locks need it only through 2.101.

## When a lock is abandoned

A contender retries for two seconds and then reports `integration_mutation_busy`. The recovery at start shares these two
seconds among all its locks, and tries each at least once. It removes a lock only in these cases:

| Contents | Removed when |
| --- | --- |
| Version 1 record | `observeRecordedHolder` answers `gone`: the PID is unused, or belongs to a process with another start time, in a PID space the record proves. The record must come from this machine: from the same boot, or with the same `machine`. One without that field goes by the host name in `pidSpace`. |
| Bare PID, or JSON with a PID that is not a valid record | The PID is unused and the file is at least 10 minutes old. |
| Empty, truncated or unknown | The file is at least 10 minutes old. |

A lock that is not a regular file, cannot be read, or belongs to another user is never removed. A process may also remove
a lock it created itself and failed to release, and treats a lock carrying its own token as its own even when the create
reported an error.

The last two rows rest on age because those forms prove nothing: a PID that is unused here can be in use in another PID
space. Ten minutes is also the bound after which the in-process flight gives up. A foreign writer that is paused for longer than that
while it holds such a lock can be overtaken.

## Takeover

Judging and removing are two steps. The remover first creates `<lock>.takeover`, a lock with the same format, and then
removes the abandoned lock only if the same file is still there and still abandoned. Only a claim holder removes an
abandoned lock, so a lock acquired in between is never the one removed. A claim whose holder died is recovered by the same
rule through `<lock>.takeover.takeover`, and so on; each level exists only after a crash at the level above.

## Locks that stay

These keep a lock whose holder is gone, because the evidence is missing: a container restarted into a new PID namespace, a
host renamed since the crash, a machine whose ID could not be read and that was restarted since (on macOS and Windows also without a restart), a start time the OS did not report whose PID was reused, and a bare PID that was reused. The
process that gives up logs the lock, any `.takeover` claim beside it, and the recorded PIDs locally. The HTTP answer carries
no path. Deleting every named file by hand is the recovery: a claim left behind would block the next takeover.

## Not covered

- `src/advisor/client-mcp.ts` edits the MCP section of client files with its own synchronous writes and does not take this
  lock.
- `records.json` of the integration store is shared by all clients, while the lock is per client file. Two processes that
  change different clients at the same moment are not serialized there.

## Verification

`tests/clients/integrations-writer-lock.test.ts` covers the record, each verdict, takeover interleavings and the files each
client locks. `tests/clients/integrations-writer-lock-processes.test.ts` runs real processes: two writers toggling one
config, several contenders on one abandoned lock, and a killed holder.
