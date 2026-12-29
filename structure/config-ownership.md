# Config Ownership Manifest

`src/lib/config-ownership.ts` keeps the owner marker (`.opencodex-owner.json`) and the uninstall
manifest (`.opencodex-uninstall.json`) that bound what `ocx uninstall` may remove from the
OpenCodex state root. The removal rules themselves are in [Config Surface](config.md).

Ownership can be claimed only while the root is empty, so a writer calls
`initializeConfigOwnership` before it creates anything there, its own lock files included. Saving
the Codex runtime (`src/codex/runtime.ts`) does this before it takes the lock beside
`codex-runtime.json`; otherwise a new home stays unowned and `ocx uninstall` refuses it
(`tests/codex-integration/codex-catalog-writer.test.ts`).

`ocx start`, `ocx ensure` and `ocx sync` claim an absent or empty home before they take their first
lock in it: `src/service/home-mutation-lease.ts` before the service-state lease, and
`acquireSyncGuard` in `src/update/sync-update-mutex.mjs` before the sync mutex. The npm launcher
takes that mutex under Node, so creation lives in `src/lib/config-ownership-create.mjs`.

A home that already holds anything is never claimed. Homes OpenCodex 2.100.30 and earlier left
unowned look the same as a directory that held someone's files first, so uninstall refuses both, and
`src/lib/config-ownership-refusal.ts` explains the cause and prints a command that moves it aside
(`tests/config/config-ownership-first-command.test.ts`).

`ocx config repair-unowned` is the explicit alternative (`src/cli/config-unowned-repair.ts`). It
never runs automatically. A preview lists the recognized OpenCodex **regular files** and returns a
snapshot of every directory entry name and type. Confirmation, or a non-interactive `--yes`, must
carry that snapshot back; an added, removed, or type-changed entry after preview invalidates it and
refuses the write. Existing unknown files, directories, symlinks, and lock artifacts are listed as
ignored and stay untouched; content-only changes to a regular file are outside the snapshot
guarantee. Repair records only the reviewed regular files in `.opencodex-uninstall-files.json`
(a v1 sidecar) and leaves `.opencodex-uninstall.json` as a v1 manifest with an empty `paths`
list. Older OpenCodex builds do not know the sidecar, so they never gain permission to recurse
into a directory that later replaces a reviewed file. New builds read the sidecar and refuse to
recurse when a file-only path has become a directory. A pre-existing ownership lock refuses
repair, since uninstall's lock lifecycle cannot prove it belongs to OpenCodex. Owner, manifest,
and sidecar publication use exclusive hard links, never replacement: an interrupted repair can
leave an owner-only marker or an owner-plus-empty-manifest pair that a later repair completes,
but neither authorizes uninstall and neither is deleted by a racing repair. `repairUnownedConfigState`
implements that protocol; the quota pool identity writer registers its file only after the path is
a regular non-symlink file, and only with the same home identity it inspected.
`tests/config/config-ownership-unowned-repair.test.ts` covers the snapshot contract, unknown-file
changes, directory/symlink exclusion, owner-only recovery, sidecar semantics, and quota identity
behavior.

Managing the Advisor table in the operator's Codex `config.toml` leaves this manifest unchanged,
including when the Codex home sits inside the OpenCodex state root. Advisor marks the table
in the file and records its canonical path and block digest for cleanup.

## One lock for every manifest update

Every manifest read-modify-write holds one cross-process lock, `.opencodex-uninstall.lock` in the
same root. It is a `BEGIN IMMEDIATE` SQLite transaction on that file, the OS-held primitive the
config mutation lock in `src/config/mutation-lock.ts` uses: closing the handle releases it, also at
process exit or crash, so there is no stale owner to recover. That module cannot be reused directly,
because it records its own database through `recordOwnedConfigPath`.

- `recordOwnedConfigPath` re-reads the manifest from disk under the lock, never from its process
  cache, and replaces it atomically. Processes that share a home therefore keep each other's entries
  (#8093). A path the cache already lists returns after one `lstat` only while the manifest is still
  the file this process last saw under the lock; any other process's write, including a tombstone,
  sends it through the locked check.
- SQLite's own busy wait is off: a lock still held after a 50 ms bounded retry throws
  `ConfigOwnershipLockError` and nothing is written. The retry is synchronous, so a held lock blocks
  the calling thread (and the event loop) for at most those 50 ms, never indefinitely. A
  path the manifest already lists is still accepted while the lock is busy: the manifest is replaced
  atomically, so an unlocked read is a consistent version, and the path is refused only when that
  version carries an uninstall tombstone. Only a new path needs the lock.
- `configPathOwnership` is the read-only check: it reports whether the manifest lists a path or one
  of its ancestors, lists neither, or the home has no ownership metadata, writes nothing, and throws
  `ConfigUninstallInProgressError` under a tombstone like a registration. A writer that must not adopt
  existing data (the ocx-child cache fill, `src/link/child-binary-cache-start.ts`) creates its directory
  first and registers it only then (removing it again, only if it created it, when the registration
  fails, and stopping when the home's metadata vanished meanwhile), adopts an unlisted
  one only when it is empty, owned by this user and writable by nobody else, and leaves any other alone.
- A registration that would push the manifest past 1,024 paths, or past the 64 KiB metadata limit
  less room for the tombstone, records nothing and warns once, so the manifest always stays one
  uninstall accepts. Writers keep working, and uninstall reports such files as residual paths. A
  tombstoned manifest may use that reserve when it is read, so a home whose older manifest already
  sits at the limit still resumes an interrupted uninstall; without a tombstone the limit is unchanged.
- The lock file is created only while ownership metadata exists, so a refused uninstall of a home
  without metadata leaves that home untouched. A holder that finds both metadata files gone removes
  the lock file only if the path still names the file it locked; a new installation may already
  have created its own lock there. A waiter whose lock file was unlinked under it retries against
  the current path.

## Uninstall tombstone

Uninstall holds the lock for its whole run: it validates every manifest path, writes an
`uninstallStartedAt` tombstone, removes abandoned metadata temp files, removes the snapshot
(a listed symlink is unlinked even when its target is gone),
and deletes the owner marker and then the manifest. It unlinks the lock file while still holding
it, so a process that takes the old file afterwards sees the path change and retries instead of
working beside a new installation's lock; Windows refuses to delete a file any handle has open, so
there the unlink is retried after release and succeeds only when no other process has it open.
Only an empty, single-link lock sidecar is removed after release. SQLite manages the `-journal`
and `-wal` names of the lock database itself (opening the empty lock database removes them, as
any lock acquisition does); a `-shm` holding data stays and is reported.
While the run holds the lock, a second uninstall is refused as busy and a new path cannot be
registered. A listed path read without the lock is refused by the tombstone, except inside a
process's own uninstall teardown scope (described below), where it is accepted as recorded. So
nothing new can be recorded behind the snapshot by another process. (A writer that registered
before the tombstone can still create its file afterwards; see the last item below.)

- A registration that acquires the lock after the tombstone throws
  `ConfigUninstallInProgressError` and writes nothing. A racing registration is therefore either in
  the snapshot and removed, or refused. One that arrives after the metadata is gone while the root
  still holds other files records nothing, and its file is reported as a residual path if it exists
  when uninstall lists what remains (a file created after that point is not seen by that run). One
  that arrives when the root is missing or empty creates new metadata and records its path there.
  Between the two final unlinks only the tombstoned manifest remains; a registration that finds it,
  including one from a process that cached the ownership earlier, is refused as an uninstall in
  progress, not treated as an unowned home. A home cached as unowned is re-read on later
  registrations, so an owner marker another process writes late is picked up, and a root that has
  become empty is claimed like an absent one. An uncached or previously unowned registration with a
  manifest but no valid matching ownership pair waits up to 100 ms for publication to finish, including when the owner
  file exists but its JSON is still being written. A complete pair loads immediately; a tombstoned
  manifest without an owner is not treated as creation. Expiry records nothing, and damaged or
  mismatched metadata never grants ownership; uninstall reports an unrecorded file as a residual.
- An interrupted uninstall (a crash, or a path it could not remove) leaves the tombstone. Registrations
  keep refusing, and the next `ocx uninstall` finishes from the same manifest. The rerun's own cleanup
  steps (Desktop picker, disconnect, integrations) run inside `beginConfigOwnershipTeardown`, where this
  process's registrations skip the tombstone check: its remover snapshots the manifest under the lock
  afterwards, so whatever they add is removed in the same run. Under the lock it also
  removes manifest temporary files a stopped write left behind, but only one whose content is a
  manifest with this home's owner id and root; any other file with such a name is kept and
  reported. Under the tombstone (with or without
  the owner marker) the same scope records a path that does not exist yet, such as the config
  mutation database an older snapshot lacks, and never adopts an existing entry the snapshot does
  not list. An initially owned name may use a fixed recovery reserve past the usual caps, so an
  older full manifest cannot strand the files the rerun's own cleanup creates.
- Creation writes the manifest before the owner marker, and uninstall deletes the owner marker
  before the manifest. Both pass through a manifest without an owner marker; only uninstall's carries
  the tombstone, so a home being created is never taken for a stopped uninstall. A run that stops
  after deleting the owner marker leaves the tombstoned manifest, which still holds the owner id,
  the root and the exact snapshot: the rerun resumes from it and removes only the paths it lists. A
  name every new manifest starts with but this one omits is never removed. A home with an owner
  marker and no manifest is refused untouched. A root holding nothing but the empty lock file and
  empty lock sidecars (Windows keeps a file another process holds open; the lock never writes data)
  is cleared once the lock can be taken, and refused while it is held. Without ownership metadata,
  any lock-named file that holds data, a sidecar without the lock file, or any other file makes the
  home refused untouched.
- Callers that create a file only after registering it skip that file on a refusal: the restart
  handoff log is not opened, and service log rotation registers its generations before every
  rotation, so a tombstone written while the service runs stops it. Any other failed registration
  (a busy or broken ownership lock) skips at most three rotations in a row; then the log rotates
  unrecorded, as on a full manifest, so a lasting lock fault cannot let it grow without bound. The OAuth store's one-time
  legacy backup is registered before it is copied (`registerOwnedConfigPath` tells an unowned home
  from a full manifest): a thrown registration defers the migration so the legacy store stays for a
  later attempt, and a full manifest skips the copy rather than leave credentials uninstall cannot
  remove.
- The guarantee covers manifest entries. A process that recorded a path before the snapshot can still
  create that file after uninstall removed it, which is why uninstall stops the service first. A run
  removes whatever is at a listed name when it gets there, and a resumed run does the same; it keeps
  no per-file identity.

## Removal stays inside the root

`removeOwnedConfigState` resolves the config root to its realpath once, at the start, and every later
step of the run (the lock, metadata, temp files, entries and the final rmdir) uses that canonical
path and never resolves it again. It records the root's device and inode at that point; before the
lock, before the tombstone, before each entry, before temp cleanup, before the metadata unlinks and
before the final rmdir it confirms the root is still that directory, real and resolving to itself.
A change found before the tombstone is refused without changing owned state (a change found under
the lock can leave the ownership lock file in place); one found later ends the run partial. Residual
paths are reported in the spelling the caller passed. A root reached through an
aliased ancestor, such as macOS `/var` for `/private/var`, therefore still works, and a root that is
itself a link is refused as before. `src/lib/config-ownership-removal.ts` resolves every manifest
entry from that root. Immediately before
each unlink, directory listing and rmdir it lstats every directory from the root down to the entry's
parent. Each must be a real directory, not a symlink, junction or other reparse point, and the
root must still resolve to itself while the parent's realpath stays inside it (names are not compared
as strings, so a case- or normalization-insensitive volume may store them in another spelling). An entry that fails stays in
place and is reported as the residual path; the run ends partial with the tombstone kept, so a rerun
resumes once the directory is fixed. A link on the way to an entry, or a lookup that fails for any
reason other than absence, is reported the same way. Links are never followed, even toward a location inside the
root. A final-component link is unlinked itself, never its target. Inside an owned directory every
child repeats the check, and so does the final rmdir.

An elevated uninstall (effective uid 0 on POSIX; an elevated token on Windows) runs only when the
directories it touches belong to the running account alone. A Windows token the native probe cannot
read (Bun cannot run `bun:ffi` on ARM64) is checked as elevated, and a refusal then says that
elevation could not be determined.
The config path as given, which the teardown steps before the remover use, must resolve only through
directories no other account can change and links owned by the running account or root, following
each link target the way the kernel does; on Windows it may contain no link at all. A root that does
not exist yet needs its nearest existing directory closed to every other account. Then the canonical
root, its ancestors and every directory in its tree are checked, because teardown steps before the
remover read and write files anywhere in the tree. A link anywhere in the tree, to a file or a
directory, must resolve to the root or inside it through directories and links that pass the same
walk as the given path; on Windows the tree may hold no link at all. On POSIX the root and those
directories must be owned by the effective uid with no group or other write bit, and each ancestor
must be owned by it or by root and not shared-writable unless sticky; on macOS no listed directory
or link, including every one the walk of the given path passed, may carry an ACL allow entry. On
Windows they are read with the `write-private` and
`trusted-ancestry` policies of `src/lib/windows-owner-acl.ts`, in reads of up to 256 paths that each
have their own deadline (above 16 paths the synchronous reader takes them over stdin), so a large tree
costs more reads and is not refused for its size. Link chains are followed up to 40 links, the Linux
limit; a cycle stops there and is refused. Otherwise the run is refused as a whole. `ocx uninstall`
checks this before its first teardown step; the remover checks it again before it takes the lock,
which a refusal there never creates, and once more under the lock before the tombstone, which a
refusal there never writes. During an elevated POSIX run every directory the removal passes through
is held to the same owner and mode rule.

Each check describes the filesystem at the moment it runs. Bun and Node expose no
directory-handle-relative unlink, so the guarantee does not extend to a concurrent change made by the
same account between a check and the removal that follows it.

`tests/config/config-ownership-concurrent-record.test.ts` covers concurrent registrations, a
registration racing uninstall (with each outcome it can end in forced in order: removed, refused by
the tombstone, reported after the run, and kept listed for the rerun behind a refused or partial run),
the tombstone refusal for cached paths, a rerun after an interrupted uninstall or a leftover lock
file, the busy lock, a home without metadata, and log rotation.
`tests/config/config-ownership-removal.test.ts` and `tests/config/config-ownership-uninstall.test.ts`
cover linked and dangling parents, unreadable entries, a directory replaced after it is listed,
final-component links, aliased roots, and the elevated refusal.

## Windows permission steps

`src/lib/windows-secret-acl.ts` sets the permissions of private files and folders. Asynchronous steps
of one process run in order (`src/lib/windows-secret-acl-order.ts`): a file step waits for earlier steps
on its folders, a folder step for earlier steps on or below it. Each step only waits for steps
registered before it, so no circle can form, and the wait counts against its own deadline. A command
that never exits holds later steps back for five seconds at most. Synchronous steps cannot wait.

Every sequence is read back before it counts (`src/lib/windows-secret-acl-verify.ts`): inheritance off,
full control for the user that no deny entry takes back, no inherited entry, no broad group, and the
read entries of elevated staging when they were asked for. Another entry somebody set explicitly is
accepted, and so is a deny entry for a group other than those, because membership is not known here;
it grants nothing, and an open it blocks fails by itself. A wrong result repeats the sequence once, then fails with `EACLVERIFY`.
`src/lib/windows-file-permissions.ts` reads the list without a child process on x64; elsewhere one
`icacls /save` supplies it with account identifiers, because printed names depend on the console code
page. A file or folder that already grants only the user, and is unchanged since before the read,
needs no command.

Every file that comes or goes changes the time of its folder, which ends the memo of a finished sequence.
A folder that this process hardened, that is still the same object and whose list still shows the state
above keeps its memo without another command. Without that rule a folder with explicit entries for SYSTEM
or Administrators, which are kept, ran the three commands after every write into it. A strict runtime
folder and elevated staging do not use the rule (`tests/windows/windows-acl-folder-renewal.test.ts`).

`src/lib/windows-secret-repair.ts` restores a private file that lost the entry of its user. It accepts a
regular file with one name that belongs to the user and whose list is empty, or is cut off from its
folder and holds only explicit entries of SYSTEM, Administrators and a logon session that may read,
which Windows puts on a new file when its folder passes nothing on. The longer list also needs an
owner that can be read. All of this and the file's identity are checked again right before the first
command. The repair never changes owner or content and never elevates. A list with any other entry is left alone, even if none gives access. The native main claim, the owner lock, the installation secret, the service token and the
Windows service lock use it when an open is refused, then open once more. For the service token that is the
service install only. readServiceApiTokenState never changes permissions and reports the file as unusable. A caller that hardens before
it opens needs no repair. `src/cli/doctor-private-files.ts` applies it in `ocx doctor` to the files the
ownership manifest lists, a fixed list for homes without one, and the two lock files in CODEX_HOME.
It judges a file by what the list gives the user's own account, because an elevated process can open
files the user cannot open later. Trying to open the file only adds a refusal the list does not show. If the list cannot be read, a successful
open counts only in a process without administrator rights. Otherwise doctor says that the file was not checked.
An entry for Administrators counts for the user only if the account has those rights in every process, which
`isAlwaysElevatedWindowsUser` reads from the process token.
Only that command may also try a file owned by the Administrators group, which succeeds in an elevated
terminal. Codex's own `auth.json` is never touched, also when both homes are one folder.

`tests/windows/windows-secret-acl-order.test.ts`, `tests/windows/windows-secret-acl-verify.test.ts` and
`tests/windows/windows-secret-repair.test.ts` cover these rules;
`tests/windows/windows-secret-repair-native.test.ts` repairs real files on Windows.

### Checks that read in the process first

On Windows x64 every check in `src/lib/windows-owner-acl.ts` first reads owner and list in the process
itself, through `src/lib/windows-held-permissions.ts`, and applies the same policies. Only a batch in which
every entry clearly passes ends there. The whole batch goes to one PowerShell read, which decides as before, for:

- an unknown entry type, a failed read or a refusal
- an owner whose rights depend on group membership
- a drive that is not a local fixed one, also when its type is unknown
- a link in the path, a network path, a short name, a device name or another name the two readers could resolve differently
- an object of another kind than expected, or a closing backslash after the name of a file

The folders on the way are checked from the drive down before the object is opened. An
asynchronous check pauses after every 64 entries and then checks the folders again. The
object is opened once, for its attributes and permissions only, and without the backup privilege. Kind, final path, owner and list all come from that
handle, and the final path has to be the one that was asked for. The check of the folders does not guarantee that a
link is never followed: a program that may change such a folder can put one there between the check and the open.
What the link leads to is never used, because its final path is another one. Known limit: a folder that is replaced
during a check by another real folder with the same name is not noticed. The PowerShell read has the same gap, because
it looks up one path after the other.

Both reads share one limit, the caller's or five seconds, whichever is shorter. It includes the setup of the reader and is
checked before every object. Reading
that takes longer is a failed check and counts as one that ran out of time. A read in the process cannot be interrupted,
and nothing else runs on that thread until it is over. That is why only local fixed drives are read there.
`tests/windows/windows-held-permissions.test.ts` covers the order of these steps and
`tests/windows/windows-owner-acl-readers-native.test.ts` compares both readers on real files.
