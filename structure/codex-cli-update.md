# Codex CLI Update

`src/codex/cli-update-plan.ts` builds a read-only plan using process observations from
`src/codex/app-server-processes.ts` and the [runtime inspection contract](runtime.md#lifecycle).
[Explicit Windows observation](runtime.md#explicit-codex-cli-installation-observation) neither
discovers a Codex home nor reads or writes its state.

The plan finds npm on the inspected launcher PATH. [Windows](#windows-read-only-plan-predicate) first
checks the selected prefix for its own `node.exe` and npm, even off PATH. Only a confirmed missing
`node.exe` permits PATH fallback. For exact versions and the manual fallback, the displayed command
sets both `--registry` and `--@openai:registry` to the official npm registry.
Managed apply separately verifies its bound archives before installation.
Before Bun loads project dotenv, `bin/ocx.mjs` captures HTTP_PROXY, HTTPS_PROXY, ALL_PROXY,
NO_PROXY (any case) and NODE_EXTRA_CA_CERTS, preserving spelling, aliases and empty values.
`src/cli/launcher-context.ts` validates and freezes this proof-bound allowlist. With PATH/PATHEXT,
`src/cli/codex-cli-update.ts` passes it to the npm resolver, which replaces all ambient aliases.
Project dotenv cannot fill gaps or change precedence. Older snapshots without a map supply no
transport settings. Reports and diagnostics never include the captured values.
For orchestrated OpenCodex updates the launcher intercepts plan/apply before desktop
handoff and boot restoration, resolves Bun without installation, and delegates npm/pnpm
apply to the Node driver. The [update transaction contract](ops/service-and-sidecars.md#bun-updater-ownership-transaction) owns admission and verification.
For `sync`, the launcher acquires the home sync/update mutex before Desktop handoff or Bun launch and holds it until that child exits. A current Bun child reuses the lease only when its recorded live sync holder is its parent and the launcher pid matches the inherited claim; old Desktop CLIs remain protected by the launcher lease.
Registry integrity requires a canonical base64 SHA-512 digest of exactly 64 bytes; malformed or truncated tokens refuse the target.
Plan identity also binds a bounded content observation (installContentDigest): a versioned file set
fixed by the supported npm-global layout — the package manifest, its declared bin/codex.js
entrypoint, and the platform backing manifest plus vendored binary at the layout's modeled
locations. The vendored binary is streamed in chunks under a finite 1 GiB bound sized for the
published backings (about 297 MB for linux-x64 at 0.163.0). The actually selected launcher stays bound through the existing canonical-path and
manifest-linkage provenance; the observation covers those files' bytes only and claims nothing about
which file a launcher run would execute, artifact authenticity, or the rest of the install tree. The
modeled locations follow Node's module lookup evaluated against the bound inspection environment
— the captured PATH/NODE_PATH/HOME and the node binary that PATH resolves — never the
inspecting process's own runtime globals. The backing is selected by the Node launcher's
`process.arch`, carried in the same snapshot, because a Bun override or PATH fallback may run a
different architecture under Rosetta; a snapshot without it falls back to the inspecting process's
arch, and an unknown value invalidates the context. The optional HOME/NODE_PATH seeds are withheld on
Windows, where the modeled lookup never runs, and dropped when they would push the serialized
launch context past its cap, so the selection snapshot survives: a local optional-package lane can
still bind, while the global and vendor-fallback lanes stay unmodelable and fail closed. Missing
required files, an out-of-prefix resolution, an unreadable or mid-observation-changed file, a
retargeted selection link, or an unmodelable global lookup all fail closed. The selector and lexical
links are checked after the final file-identity pass while native descriptors remain open; this
observes linkage at that boundary and does not prevent later symlink mutation. A managed install with
no bound content is refused install_content_unverified before any registry query. The digest is
observation only — it carries no execution guarantee — so the apply phase re-observes
rather than rely on it. The observation is opt-in: the plan path requests it because the planId
binds it, while a bare check leaves the digest null rather than paying the bounded read.
Selection observation uses the runtime resolver with provenance's bounded no-follow, nonblocking state reader and local executable-path policy. Windows supports the restricted handle-bound plan predicate below; other Windows layouts remain deferred.
Its child environment drops npm configuration overrides, named Node startup/output controls,
the `LD_*`/`DYLD_*` loader families and the OpenSSL startup configuration and
provider/engine search variables; proxy settings and `NODE_EXTRA_CA_CERTS` remain supported.
Ambient NODE_COMPILE_CACHE is replaced with an owned path inside the isolation directory because
npm's own enableCompileCache() otherwise recreates a default cache outside that directory.
Distinct npm config files, npm/Node caches and logs stay under the owned temporary root with best-effort
cleanup; a cleanup error does not replace the computed plan/refusal. Both resolvers remove the root
through `removeNpmConfigIsolation`, which retries only `EBUSY`, `EPERM` and `ENOTEMPTY` (a Windows
scanner or indexer still holding a file npm just wrote) over `NPM_ISOLATION_REMOVE_BACKOFF_MS` (about
3 s), because Bun ignores `rmSync`'s `maxRetries`; any other error leaves the root at once. Registry metadata
and the request-path process-table scan wait off the server event loop: the bounded npm
children and the darwin/Windows enumerations resolve asynchronously while keeping the
per-query deadline, bounded output, termination and status-null refusal lanes of the
synchronous contract, so a stalled registry cannot park unrelated proxy requests or
streaming; the apply re-scan uses the same async scan. Linux /proc observation remains
synchronous underneath as bounded filesystem reads rather than a child-process wait.
The POSIX update scan includes all readable users by default, retaining an explicitly injected UID scope.
Both process filters exclude the Windows helpers `codex-chrome-native-host.exe` and `codex-windows-sandbox-service.exe`.
Linux per-process `status`/`cmdline` read failures invalidate a complete observation except for `ENOENT`
(a process that disappeared); incomplete observation refuses with `blocked_process_state_unknown`;
the restart/kill path skips unreadable entries while retaining independently verified same-user app-server targets. On Windows the app-server scan scopes each candidate by its process token owner SID through `PROCESS_QUERY_LIMITED_INFORMATION` and `TOKEN_QUERY` in the same PowerShell process, binding the handle's creation time to the CIM row so a reused PID is skipped; an unreadable token or handle falls back to the existing `GetOwner` method. A readable foreign SID is excluded, and an unverified candidate or failed top-level CIM query still emits the incomplete sentinel. The 8 s synchronous and async enumeration limits are unchanged. The live PowerShell token/fast-path and forced-fallback regressions in tests/codex-integration/codex-app-server-processes.test.ts are Windows-only and skip elsewhere, so Windows CI is required for native coverage. This plan neither installs a runtime nor signals
an existing Codex session. Windows enumeration/installation limits remain unchanged.

## Windows read-only plan predicate

For the terminal, `src/codex/cli-windows-plan-provenance.ts` requires a proof-captured, drive-absolute
`CODEX_CLI_PATH` naming the exact standard npm `codex.cmd` grammar. The global npm
package prefix comes from the shim directory and its `node_modules` tree. A prefix-local
`node.exe` and npm bind as the shim's own interpreter toolchain. When the local probe
proves `not-found`, the captured PATH's Node/npm pair binds instead as the updater's
metadata toolchain; a refused or reparse probe never counts as absent, and a separate
toolchain without the launcher arch anchor stays refused because its arch could not be
tied to the selection at all. The bound Node is never claimed to be the interpreter a
later `codex.cmd` invocation resolves: the shim's bare `node` falls through to the
ambient invocation working directory — CMD prefers the current directory over PATH —
and no launcher snapshot can carry that per-invocation property. The production runtime resolver confirms the explicit Codex override's
priority without saved-state reads or probes. A PE header binds Node's architecture;
the package manifest/bin, npm manifest/bin, Node and the first in-prefix platform
package plus native backing are observed together. Backing lookup follows the
nearest-first Node lanes and is repeated while the files and ancestors remain held.
Native handles refuse reparse points, writers and rename/delete sharing; initial
manifest and Node identities must match the final observation. Plan paths and configured manager roots must match their held handles' normalized long DOS names; unresolvable or aliased roots refuse management.
A sharing violation (`STATUS_SHARING_VIOLATION`, reason `sharing-violation`) means another opener holds write or delete access at that moment, such as a rename into a shared ancestor. The reader repeats the whole observation from scratch after 25, 75 and 200 ms, only while no finalize callback has run, and still refuses if the conflict outlasts those waits (#9365).
Manager roots remain held through inspection and metadata queries. Text stays bounded to 256 KiB and Node to 128 MiB. The native backing uses the same finite 1 GiB
`MAX_NATIVE_BACKING_BYTES` as POSIX, defined in `src/codex/cli-installation-limits.ts`.
The native reader bounds aggregate requests to that backing plus 128 MiB Node
and twelve 1 MiB text requests; hash-only bytes are never buffered whole.
Only the opt-in content observation streams the entrypoint, npm CLI, Node and native bytes. The
plan path sets it, so the plan-bound `installContentDigest` is preserved; a bare check holds the
same files open and identity-checked, reading only bounded manifests, shim bytes and the Node PE header;
entrypoint, npm CLI, native and full Node digest streams stay unread, with a null `installContentDigest`.

PATH-only candidates, unverified wrappers, global/vendor fallback,
app/Store/MSIX bundles and version-manager ownership remain unverified and unmanaged.
With no launcher snapshot, only the packaged x64 dashboard can ask `src/codex/cli-update-windows-desktop.ts` to bind the default local Windows npm and Node folders, pinned autostart record, current sidecar's exact three shims and three standard npm originals. A byte or path mismatch stops selection. Only the held callback admits that selection. For the record JSON, bind the handle's identity, creation and write times, attributes, single unnamed stream, bytes, owner, group and DACL. Reapplying identical metadata can advance ChangeTime alone. A late version child keeps the original callback and all seven file pins through both final observations. A failed read-only preflight can be repeated. Consume reversal authority before releasing the image and never repeat any move. An unmodified publication or a complete reversal retains only the readback of the original packages. An incomplete reversal stays blocked.
`src/codex/cli-update-windows-publish.ts` publishes the two verified package trees from private staging after repeating the selection and process checks. npm cannot retire the live shims. After a failed move or a definite failed version check, the worker reverses recorded moves at most once under the staging and prefix locks, only if the reversal preflight confirms authority, unchanged directories and package contents, matching command selection and no active sessions. If a new session blocks reversal, the worker preserves the staged state and reports `ambiguous`. It reopens selection only after the original installation and command selection match. Ambiguous lifetimes and incomplete reversals keep the owner and recovery evidence. If the final record ACL check fails during deferred recovery, the worker keeps the record and launcher handles open. The next explicit recovery rechecks the original installation and command selection before retrying the ACL check. If they no longer match, it retains the locks. It never reinstalls the package or repeats file moves. A changed binding still fails validation.

`src/codex/cli-windows-standalone-provenance.ts` recognizes OpenAI's standalone installer
before that predicate runs, when no candidate is configured or `CODEX_CLI_PATH` names that
installer's own `codex.exe`. The visible bin directory is `Programs\OpenAI\Codex\bin` under the
known-folder LocalAppData from `src/codex/windows-local-appdata.ts`, never an environment value.
It must be a junction to `<root>\packages\standalone\current\bin`, and `current` must be a junction
to `<root>\packages\standalone\releases\<version>-<target>`. Each junction is read by name while
`src/codex/windows-installation-files.ts` holds its parent directory. The release's
`codex-package.json` (layout 1, entrypoint `bin\codex.exe`, directory named `<version>-<target>`)
and `bin\codex.exe` are then held under their canonical names, and both junctions must read back
unchanged. The report is `standalone-unverified`, unmanaged and unattested, with `package-manifest`
version evidence. It does not establish which `codex` PATH selects. The plan refuses it as
`not_managed` before any registry query or process scan. Every other layout keeps the deferred report.

The explicit `attest` report stays observation-only. Only the production plan predicate
creates private plan evidence; copying a public report cannot enable Windows planning.
Refusals retain fixed gate codes and available native/derivation reason codes in a report-keyed
WeakMap, exposed only by `windowsCodexCliPlanRefusalForTests` for regression failure messages.
These diagnostics contain no paths or exception text, do not serialize with the report, and
do not change managed status, content digests, private plan evidence or fail-closed decisions.
This observes linkage and content, not publisher authenticity or a whole-tree guarantee.
The fresh-source Worker case in tests/codex-integration/codex-cli-windows-plan.test.ts
rebuilds private evidence through the native inspector inside that realm before resolving
owned fixture metadata. It does not establish compiled-worker or Windows ARM64 support.
Metadata queries use the observed Node/npm paths under freshly matching held handles,
the existing isolated npm configuration/cache, and the pinned registry. No installer runs.
Before metadata executes, `openWindowsCliToolchainAuthority` in `src/codex/cli-update-windows-toolchain.ts`
opens the complete npm package tree with reparse-refusing relative handles, verifies every owner/ACL
under the prefix's write-private policy (deduplicating identical `(path, directory, policy)` targets while
preserving the 8,192-entry bound and observations digest), and holds Node plus module lookup directories.
ACL reads use handle-normalized long paths, including for 8.3 input spellings. A bounded whole-tree
digest (streamed with reusable path/hash buffers) enters the plan ID; post-approval drift changes it.
Apply retains the authority through pack, install and version verification, including unknown lifetimes, with `holdWindowsCodexCliPlanToolchain` passing `content = false`.
The bounds are 8,192 entries, 128 MiB per file and 512 MiB total; unsupported authority refuses execution.
`src/codex/windows-npm-execution.ts` installs an argv-bound synchronous Node resolution hook before
npm's entrypoint. Both CommonJS and ESM may load only builtins and files within the held npm tree;
ancestor/global fallback, including a later-created volume-root node_modules, refuses before module
execution. Node before 22.15 (and 23.0 to 23.4) lacks these hooks and stops before npm; metadata and pack read the marker that the module then prints (`npmNodeUnsupported`), Node before 18.18 is asked for its version, and the plan refuses with `node_unsupported`, that Node's version and path, and the npm command. The install runs only after both on the same pinned Node. A toolchain whose permissions or layout are not accepted is never started and refuses with `node_not_trusted` and the refused path, without a command, which could start the same Node; one that could not be opened just now stays `target_unresolved`, and an entry whose checksum, address or package metadata is not accepted is `target_unverified`, without a command. A version that changes between the two queries or cannot be read is `target_unresolved`. The worker removes the command from every plan while the recovery records refuse admission (`withoutCommandWhileUpdateIsOpen`). Executable-local DLLs are pinned too.
A completed Windows plan has a deterministic ID. Only the bounded x64 prefix predicate below
may set `applicable: true`; other observed layouts retain `windows_apply_disabled`.
Active/unknown sessions still refuse earlier. Apply never overrides a refused plan.

## Independent Windows child lifetime primitive

`src/codex/windows-cli-child.ts` supplies an opt-in Windows x64 child owner, with native ABI/handle
ownership in `src/codex/windows-cli-child-native.ts` and overlapped output in
`src/codex/windows-cli-child-pipe.ts`. Windows apply consumes it for pack, installer and version
children. ARM64 is unsupported.

It starts only an explicit drive-absolute `.exe` plus argv: `CreateProcessW(CREATE_SUSPENDED)`,
assignment to a non-inheritable Job, then `ResumeThread`. Installer/verifier Jobs have a random
global name and protected current-user DACL for durable read-only recovery; other Jobs stay unnamed.
An existing named object refuses creation. Update invocations use original handles; no PID reopen,
shell, breakaway fallback, process-count limit or kill-on-close limit (non-update callers such as the
foreground advisory probe may opt into `killOnJobClose: true`, which pairs
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` with `PROC_THREAD_ATTRIBUTE_JOB_LIST` before `CreateProcessW`
so assignment is atomic with process creation and no unassigned process can exist). Assignment/resume failures
reap the original suspended primary before user code; failed termination retains an unknown owner.
`STARTUPINFOEXW` and an explicitly rooted attribute buffer whitelist exactly the three owned,
inheritable stdio handles with `bInheritHandles=TRUE`. Parent read/event/Job/process/thread handles
are not inheritable, and parent copies of the stdio ends close before any await. This is forward
isolation from unrelated inheritable handles, not reverse protection from a foreign unrestricted
`CreateProcess(TRUE)` while those stdio handles are temporarily inheritable.

The output pipe uses an unpredictable name, a protected current-token-user DACL, remote-client
rejection, and a real overlapped read buffer/event. Cancellation retains that memory until native
completion settles; neither `PeekNamedPipe` nor a Worker script URL is used. Whether a read is pending, over or failed is
decided by the status that Windows returns or writes into that memory, never by `GetLastError`: that is a second call, and Bun
can make a Windows call of its own in between. The log names a failed read with the call and its status, unless the child
already had another reason to fail, such as its deadline. The log keeps the first one. The memory comes from
`src/lib/fixed-buffer.ts`, so Bun does not move it while a read is pending. Captured bytes are decoded together
as UTF-8. Installer output is discarded; pack captures 1 MiB and continues draining excess without termination. Neither policy adds an overall deadline or running-abort kill. Version
alone has the existing 16 KiB, 8 second deadline and 1 second reap policy and may terminate its Job.
A termination acknowledgment, timeout, I/O error, failed wait/query or PID absence is not terminal.
The original primary handle must signal and a successful Job accounting query must report zero
active processes; exit code 259 is valid once that handle signals. Output still drains after Job
emptiness. Normal `CreateProcess` descendants are covered; WMI-created processes are not claimed.
`cleanupComplete` separately establishes disposal: terminal plus EOF can still leave failed-close
handles owned. Such owners and lease/staging remain retained with `child_cleanup_failed`; the job
projects the child as terminal and the lease as retained, without claiming successful cleanup.
Unknown results retain the owner and all lease/staging obligations. Setup failures with no process
use `cleanupUnstartedWindowsChild` to release only owned handles.

The Windows transaction adopts lifetime and lease/staging retention before every child start,
including pack. Its strong owner registry keeps unknown children and their toolchain pins alive.
The npm `--fetch-timeout=120000` remains a separate fetch policy, not a process lifetime deadline.
tests/codex-integration/codex-cli-windows-child.test.ts exercises actual owned native fixtures,
including overlapping whitelist isolation, stdout-free descendants, incompatible nested Jobs,
pre-user-code failures, byte caps, cancellation settlement, wait/query failures and version reaping.

## Independent Windows archive layout

The independent `src/codex/cli-update-windows-layout.ts` verifies Windows x64 archives and
returns only prefix-relative expected files, sizes and content digests; `applicable` and
`mutationAuthority` remain false. The Windows transaction consumes this content contract only
after obtaining separate selection and installation authority.
The main root is `node_modules/@openai/codex`; the explicit sibling backing is
`node_modules/@openai/codex-win32-x64`, with `vendor/x86_64-pc-windows-msvc/bin/codex.exe`.
Exact direct-version and npm-alias references retain the archive verifier's metadata/linkage rules.
An opt-in Windows archive mode uses `src/codex/cli-update-windows-paths.ts` to reject ASCII case
and file/directory collisions, ADS, device names, trailing dots/spaces and unknown non-ASCII paths,
including directory records. Embedded node_modules files cannot shadow the modeled backing.
The full native member still streams into its digest; at most 4 KiB from that same stream is retained
for the AMD64 PE32+ header check. This does not prove a complete valid image, signature or execution.
Native members remain unbuffered and Windows does not use POSIX executable-bit admission.
The exact codex/codex.cmd/codex.ps1 size/hash expectations model npm cmd-shim 8.0.0's node-shebang
output; tests/fixtures/codex-windows-npm-shims.json records the official npm tarball URL/integrity,
raw archive source-file hashes and actual exported-function generation with intercepted filesystem
calls. All three generated strings matched the retained bytes. No npm installation or lifecycle
script ran; the offline fixture test checks byte consistency, not registry provenance afresh.
Other shim grammars remain unsupported. All archive auxiliary files enter the expected set and digest, and
readback comparison requires the complete set. The consumer separately proves live held
file identities, package lookup, selected Node/shim and write authority; a matching DTO grants none.
Coverage: tests/codex-integration/codex-cli-update-windows-layout.test.ts uses only synthetic
archives and captured shim bytes, with no npm installation or native executable invocation.

## Explicit Windows x64 apply

`src/codex/cli-update-windows-apply.ts` implements the Windows transaction behind the existing confirmed CLI/HTTP admission and planId contract. `src/codex/cli-update-windows-observation.ts` admits bounded shared global prefixes: the two Codex package trees and three shims are targets, and other prefix entries (including `node_modules/.package-lock.json`) are preservation obligations. Unrelated sibling packages under `node_modules/` (outside `@openai/codex` and `@openai/codex-win32-x64`) are checked at their package boundary (no-symlink, write-private ACL, directory identity, direct `package.json` when present) without recursing into internal trees, so `@bitkyc08/opencodex` does not exhaust the 4,096-entry, 512 MiB total / 384 MiB per-file budget. Only the exact x64 `codex.exe` in the Windows backing package may reach 416 MiB during archive verification and prefix observation. Exceeding the 512 MiB total during archive verification raises `artifact_unpacked_limit`, which apply reports as `preparation_failed`. Exceeding the 512 MiB total during installation prefix observation returns `installation_readback_limit`. Before the first move, Desktop counts the retained files and directories together with the two incoming package trees. If the combined prefix would exceed 4,096 entries or 512 MiB, it returns `not_applied` with `installation_readback_limit` and leaves the live packages in place. Other unsupported layouts, links, ACLs and ARM64 refuse without repair (tests/codex-integration/codex-cli-update-windows-shared-prefix.test.ts).
Actual ACL evidence decides profile-path support; an unsafe AppData ancestor on one host does
not establish that every profile is unsafe. No existing ancestor is rehardened.
The job-store native primitives provide a separate `.ocx-codex-cli-apply.lock` lease. Prefix,
parent and package-scope directory pins deny rename/delete; ACLs are verified before creation
and before/after execution. Only newly created lock/staging objects are hardened. The current
account and kernel-equivalent administrators remain inside the trust boundary; other-SID and
filtered-token behavior is not claimed as empirically tested. Reparse paths fail closed.

The observed Node/npm pair stays pinned across awaited work. Private staging owns npm configs,
caches, Windows temp/profile variables and version state. Exact tarballs are verified before
the final fresh plan, selected command, preimage, authority and session checks. Pack and install
have no overall process deadline or cancellation kill. Unknown child state retains child handles,
toolchain pins, lease and staging; it is never converted to terminal by PID absence.

Readback enumerates both package trees (including auxiliary files), three shims, empty directories,
the hidden lock, absence of the new backing, and unrelated prefix entries. Unrelated bytes, file
identities and directory identities must stay equal; added entries make the result ambiguous.
Only the separately held transaction lock/staging is excluded. It rejects unexpected target entries,
links, unsupported Windows names, unreadable/oversized observations and untrusted ACLs. The native
reader's optional installation-domain SHA-256 uses the same held stream, retaining raw SHA-256 as
the default. `not_applied` requires identical scoped preimage and selection, not merely an old
version; it is not a claim that npm performed no I/O. A complete target is classified by readback,
not npm's exit code. Version uses the pinned Node with the verified JS entrypoint in private cwd,
then repeats selection/content observation; it does not attest arbitrary future CMD lookup.
On Windows, hold the verified native image against writes and replacement across the version probe. If its first launch advances only its NTFS ChangeTime, repeat just the version probe once. Require the original file ID, volume, byte digest, size, write time, single link, default stream, attributes, owner/group/DACL, the complete sibling inventory and the same selection and toolchain evidence. The second read must be fully stable. Never repeat npm or normalize a pre-install plan digest.
Cleanup errors remain separate from the result. The existing job execution layer retries result
persistence without repeating installation. Only staged Desktop publication can reverse its own moves. No stale-lock recovery exists.
tests/codex-integration/codex-cli-update-windows-apply.test.ts covers authority and toolchain pins.
Its siblings tests/codex-integration/codex-cli-update-windows-apply-install.test.ts,
tests/codex-integration/codex-cli-update-windows-apply-outcomes.test.ts and
tests/codex-integration/codex-cli-update-windows-apply-shared.test.ts cover real offline npm,
partial mutations, retention, persistence retry, unrelated package/shim preservation and terminal
close failure. `tests/helpers/codex-cli-windows-apply-fixture.ts` keeps cleanup ownership per file.
One JS launcher executes a compiled CLR x64 backing fixture that verifies Job membership and
returns the version. This is executable-fixture evidence, not a run of the vendor Codex product.

## Explicit POSIX apply

`src/cli/codex-cli-update.ts` accepts `apply --plan-id <32 lowercase hex> --yes` with optional JSON output.
`src/codex/cli-update-apply.ts` applies only a selected, managed, non-shim POSIX npm-global installation.
The inspector provides process-local canonical prefix/launcher/package evidence through an internal WeakMap;
public report locations are display-only and are never reconstructed into write targets.
`src/codex/cli-update-lease.ts` acquires one installation-prefix mutex without reentrancy, delegation,
waiting, or automatic stale/empty/suspicious-owner recovery. Only a matching owned directory and owner
file can be released. This apply lease is separate from service ownership leases.

Under that lease, a fresh applicable plan must match the approved ID. Main and platform metadata include
exact versions, canonical SHA-512 integrity and official registry tarball URLs; all artifact fields,
platform and inspection architecture contribute to plan identity. Platform aliases whose published
manifest name is also `@openai/codex` are modeled explicitly. The existing isolated npm environment,
cwd, cache and distinct npmrc boundary is reused for metadata, exact-version pack and install calls.
The version verification child inherits the owned Node compile-cache path, which is removed with
terminal apply staging; an uncertain live child retains that staging and its lease. A verifier setup
failure before any child exists is terminal evidence instead, so the lease is released and later applies are not blocked.
`src/codex/cli-update-paths.ts` supplies the shared POSIX ancestry policy for the lease,
mutation paths and job store. Canonical ancestors must be root/current-user owned and lack group/other
write permission; root-owned sticky ancestors are allowed. Every existing directory under the npm
prefix must additionally lack shared write permission, including executable, scope and package parents.
Their identities and permissions are revalidated before spawn. Directory links and unbounded trees refuse.
Staging is a private 0700 same-owner child of a canonical trusted temporary root; unsafe TMPDIR refuses
with `staging_path_untrusted`. Canonical temporary aliases (including macOS /var) remain supported.
Staging identity/ancestry is rechecked before install; npm temp and compile-cache writes stay inside it.
The policy excludes other-user namespace replacement, not concurrent changes by the same user or root.
`src/codex/cli-update-artifacts.ts` streams compressed integrity and tar validation with independent
256 MiB compressed, 512 MiB total unpacked, 384 MiB member and 4,096 member bounds. Only small
manifest/entrypoint bytes are retained; native and auxiliary members retain size/mode/hash metadata.
Links, traversal, unsupported tar records, dependency-bearing manifests and missing backing files refuse.
After ReadStream construction it exclusively owns the archive descriptor. The held-fd identity check
precedes explicit stream destruction, and verification waits for the close event on success and failure;
pipeline settlement alone is not close completion and the caller never closes that raw fd again.

After artifact preparation, selection/content, the approved metadata and active/unknown process blockers
are re-observed. Inside the worker realm the awaited process scan is the last yield before install; in
the same worker event-loop turn as the spawn a synchronous guard re-checks the cancellation state,
prefix identity, the byte-level preimage and the launcher's live canonical selection, and the per-job
commit fence's PREPARING-to-COMMITTED compare-exchange is the final guard before the installer spawn —
a parent cancel that already landed wins, while a cancel landing after COMMITTED defers to the live
child's close and readback. npm receives only two verified local tarball specs and an explicit canonical prefix,
with offline mode, optional dependencies omitted, lifecycle scripts disabled and no audit/fund/lockfile
side effects. Main manifests are not rewritten to make installation succeed. Cancelled preparation
refuses; cancellation during an admitted npm child waits for its close rather than killing it. The lease
and staging remain held while the installer is live or uncertain. There is no automatic retry or rollback.
`src/codex/cli-update-files.ts` compares the complete bounded regular-file sets after installation,
including auxiliary members and executable status; original-state readback also compares original modes.
The preimage covers selected roots and every planned main/backing mutation root, recording both full
existing file sets and absent roots. A newly created sibling backing cannot be called unchanged merely
because the previously selected nested backing and main package still match.
Required launcher/native paths must also pass the current user's X_OK check; another user's executable bit alone is insufficient.
After file/selection readback, the selected launcher runs with `--version` in an owned home/temp sandbox,
with 16 KiB output and an eight-second deadline. Normal exit and the exact target version are required.
Only this verification's new POSIX process group may be terminated on a deadline; an unconfirmed close/group
exit retains lease/staging and reports its PID with an ambiguous result. Its observer survives the bounded
reap result: late close plus group absence, or a group probe returning ESRCH, releases that owner's
admission and cleans up its lease/staging without rewriting the ambiguous receipt. Existing sessions are never signalled.
Verified target readback and execution are `applied` even after nonzero installer exit; unchanged full original evidence
is `not_applied` even after exit zero. Partial, unreadable or uncertain results are `ambiguous`.
Cleanup failures are path-free `cleanupErrors` alongside the computed outcome. A failed or thrown
lease release marks retention unverified without preventing staging cleanup; cleanup does not replace
the readback outcome. Uncertain live installer/version children still retain both lease and staging.
The POSIX path refuses Windows; Windows uses the separate transaction above. Non-npm managers remain unsupported.

## Worker realm and the selection commit window

The plan and apply bodies execute inside a dedicated Worker realm so their synchronous file hashing and
directory walks never occupy the parent's HTTP/event loop. `src/codex/cli-update-worker.ts` is the
per-job worker entrypoint, registered as `cli-update-worker` in the standalone build's
`WORKER_ENTRIES` (`scripts/build-standalone.ts`); `src/codex/cli-update-job-worker.ts` is the
parent-side dispatch the CLI and management route call. The desktop eligibility flag comes from the packaged parent only and cannot accompany a launcher snapshot. The run message carries the allowlisted
frozen launcher snapshot — never the parent's trustedContext and never supplemented from ambient
environment — plus two shared-memory cells from `src/codex/cli-update-selection-gate.ts` and at most
the two home overrides as transport. `src/codex/cli-update-inspection-context.ts` exposes the shared
factory that rebuilds production inspection deps from that snapshot inside whichever realm calls it, so
the worker derives its own fresh selected-command evidence; the installer inspector's mutation-evidence
WeakMap is per-realm, which is exactly why the whole job — not just its hashing — must run there.

A job is one fresh Worker, one unique requestId and the parent ledger generation; no wire generation
exists. The worker runs one message, replies and drains; a second run is ignored, so a stale
or duplicate delivery cannot attach new work to a dying realm. Settlement requires BOTH a valid reply
and the worker's own close — a done payload alone is never terminal evidence because a legitimate
result may still report installer_state_unknown or version_process_state_unknown with a retained lease
and a live verification child. The host never calls terminate(): an unresponsive worker may still own a
running npm child, so every post-delivery loss — worker death, message error, an implausible or missing
reply, or done without close inside the bounded grace — settles `ambiguous`/`job_result_unknown` with
the lease reported retained and the still-live worker tracked rather than silently leaked. A spawn
throw before the run message exists is the only `refused`/`preparation_failed` path, because no job
code provably ran. Ledger completion writes keep their existing bounded retry.

Entry installation is limited to `Bun.isMainThread === false`; importing either entry or its
test fixture in the main realm must not replace that realm's message handler. Bun 1.5.0 does not
provide `self.close()`: terminal completion removes the worker's message handler and lets referenced work
drain naturally, without `process.exit()` or parent termination. A real Bun-subprocess regression
keeps the worker alive after handler removal until that exact child exits. This establishes the
referenced Bun-child path only, not arbitrary native handles or all OS descendants. Bun's close
event marks worker termination and can precede full thread exit; it is not independent proof that
every installer descendant or retained native owner has finished.

Windows native ownership acquires an internal execution-retention token before authority acquisition.
The token roots the acquisition anchor, then the registered Owner, across registration exceptions.
The authority publishes its context to that anchor before opening pins or awaiting ACL checks.
If acquisition rejects, its finally attempts cleanup before the caller checks the published pin set;
only an empty set releases the token. Failed pins keep the context/realm rooted and report ambiguous
ownership even though no successful Authority object was returned. Native-load failure before a
context exists holds no such pins. This internal callback never crosses a job/HTTP DTO boundary.
Raw FFI handles alone are not considered Worker keepalive: unresolved process/Job/pipe or cleanup
keeps the run-once handler installed. Only successful terminal cleanup removes the Owner and releases
its token. No polling, automatic retry/reap or termination follows from retention; a retained realm
can remain resident until separately authorized recovery. A crash still loses in-memory ownership
and leaves durable state unknown. The pure lifetime test is not native disposal evidence.
Authority disposal is proved only after identity/token-fenced lock removal, absent staging and
an empty pin set. Its `resourcesReleased` evidence is separate from release's ACL diagnostic.
Disposal follows the original held objects' deletion, even if the pathname is unreadable or replaced.
Apply preserves that diagnostic in cleanup errors, but releases the execution token once staging,
toolchain and authority disposal are all proved, including during terminal recovery.
A failed CloseHandle stays in the apply-only `WindowsApplyAuthorityPins` set; its closeAll skips
failed closes instead of retrying or forgetting them, preserving Owner/token with `lease_release_unverified`.
The ordinary ledger/status PinSet keeps its pre-existing best-effort disposal contract; this change
does not claim to repair or prove all native cleanup in those shared job-store callers.
The direct authority regression registers fixture ownership before setup/acquisition, observes
the acquisition's initially empty pins, and requires release success, absent lock and empty pins
before reacquiring. An uncertain release retains its fixture and background producer for teardown;
it does not retry CloseHandle or convert namespace absence into pin-clean evidence.
Fixture teardown needs both a correlated non-retained, cleanup-confirmed result and Worker join;
the entire message stream must be well-formed and correlated with exactly one result. Worker close
alone, any foreign/error/malformed traffic, missing reply or retained owner never permits root removal.

Cancellation crosses realms through shared memory, not a message: the parent CASes the job fence
PREPARING-to-CANCELLED, the worker's `isCancelled` checkpoints read that word during its synchronous
sections, and the worker's own PREPARING-to-COMMITTED CAS immediately before the installer spawn is the
irrevocable start decision, not proof of successful CreateProcess/ResumeThread. COMMITTED is not
"cancelled" — later cancellation defers to actual child/readback evidence. A plain signal cannot interrupt a
synchronous worker section, signal-based cancellation alone is not equivalent and is not used as the
worker path's only channel.

The worker's final window is also serialized against the parent's own selection mutations through one
process-wide gate cell. The gate covers seven parent mutation boundaries: `persistCodexRuntime` and
`clearPersistedCodexRuntime` in `src/codex/runtime.ts` (busy refusal — the
`codex_cli_selection_busy` error — before mkdir, cache invalidation or the swallowing unlink catch),
the three public shim boundaries (`src/codex/shim-overlay.ts` on POSIX, `src/codex/shim.ts` on Windows; install, auto-restore, uninstall —
busy in their existing failure/deferred/removed:false shapes before namespace creation, the restore
lock and journal mutation), the remote-workspace app-server `Bun.spawn` in
`src/remote-control/workspace-codex-runtime.ts` (busy refuses after running the same bridge/isolation
cleanup a spawn throw runs, so a rejected bridge stop cannot skip isolation removal), and
`src/codex/desktop-app-restart.ts` (busy returns the new `selection_mutation_busy` skipped reason
before the restart lock, package discovery, any app quit and the handoff, so a queued relaunch — and
its own lock-acquisition failure — cannot slip inside the window). Gate contention refuses immediately: the commit
window spans the final process scan through terminal installer evidence and readback. Windows directory
observations retain bigint device/inode identities, including the second namespace check after
asynchronous ACL/file observations. Windows also
renews full authority ACL/identity, inspector and full scoped preimage after acquisition, then performs
the final process scan, synchronous held-identity/selection/cancellation checks, CAS and synchronous
native Create/Assign/Resume with no intervening await. Windows retains the gate through native Job
settlement, post-install readback and version verification. Unknown child lifetime keeps exclusion.
The process-wide gate carries an owner generation; stale release cannot free a later owner.
Observed Worker close seals PREPARING to CANCELLED before recovering that generation.
Committed Worker death, PID absence and timeout alone cannot establish installer termination.
Explicit `recoverWindowsCodexCliInstallations` uses retained original process/Job handles, then
readback before releasing exclusion; terminal proof survives a transient readback failure for retry.
Failed toolchain pin disposal remains strongly retained and surfaces cleanup uncertainty.
Handle-relative opens root every backing buffer reachable through OBJECT_ATTRIBUTES until
NtCreateFile returns, including its nested Unicode string and text, across allocation/GC pressure.
Windows ACL/content observations can take substantial
time; neither a short held window nor a hard I/O deadline is claimed. Acquisition's 30s deadline does
not bound time held. A synchronous
parent writer must not park the event loop behind it, so a held gate is an immediate busy. The gate is
one cell for the whole process rather than per-configDir because alias, junction and case spellings of
the same target must not split the exclusion; a writer on a different configDir can also see busy.
Async parent callers reserve a unique gate owner before checking recovery and await Windows ACL
reads and required recovery publication without blocking the parent on PowerShell. The native sync
and async drivers share the same pinned ancestry, private-DACL, content and publication protocol;
the async driver rechecks held identities after each ACL/hardening await. Recovery verdicts are never
cached. A denied, failed or cancelled check releases only its own generation after that check settles.
The lease's synchronous commit scope admits nested compatibility writers only for the inspected
resolved config root and the still-held owner. It ends before queued work can run. Existing sync
exports and Worker arming retain synchronous checks; a direct sync call outside that scope does not
inherit an earlier async verdict. Ordinary atomic secret-file publication and native feature commands
retain their synchronous leaf contracts; the nonblocking guarantee covers recovery admission. CLI,
machine API, restart and Remote Workspace callers use the async
entry points. Runtime publication rechecks selection inputs, cache epoch, cancellation and caller
currentness after recovery. Automatic v1 injection uses the same async admission before its config
lock when the global v2 flag needs disabling. Its synchronous feature-transition commit permits
nested runtime-pin writes while excluding the update worker; already-v1 no-ops acquire no lease,
and a newly enabled flag without admission refuses retryably before spawning.
The injection releases admission after config commit or rollback, including config-lock acquisition
failure, before its history worker starts. The feature transition retains the shared artifact preimage.
Codex feature-setting callers acquire admission before their synchronous
transition; management also holds it across single-feature command preparation, config-lock waits and child execution, and across config-root hardening, then rechecks its mode plan and
commits in the existing no-await callback. Refusal precedes combined setting writes and returns a
retryable `codex_cli_selection_busy` response. Diagnostics classify a held async parent by its exact
buffer and owner, so it cannot appear as a retained Worker. Portable gate/caller regressions and
Windows-native async ACL regressions live in tests/codex-integration/codex-cli-update-parent-async.test.ts;
tests/codex-integration/codex-cli-update-windows-pending.test.ts covers async pending-child publication
and flush, hardening, rename and readback refusal under the same protocol.
The gate's holder word carries a unique generation; release compares that exact owner, so an obsolete
observer cannot clear a later window. An installer/verifier with unconfirmed terminal state retains the gate as well as lease/staging. `src/codex/cli-update-worker-recovery.ts` observes worker close:
a fence that never committed is atomically cancelled before releasing that worker's owner, preventing a late commit after Bun's close notification. A committed fence is sealed against a subsequent
verifier spawn. After commit, worker close alone does not release admission: the published detached POSIX process group must be absent, or the worker must have published terminal cleanup. Missing
child publication stays uncertain. Recovery continues probing a known group after dispatch settlement. Preparation refusal and terminal readback release it. Cancellation precedes the holder check,
including a close before gate acquisition. Verifier arming failure before invocation preserves no-child proof; terminal durable writes retry while admission stays closed. Publication uses a bounded
pair of owner-specific temporary names, so transient storage failures cannot consume admission capacity with one new partial file per retry.

`src/codex/cli-update-recovery.ts` persists a private, token-scoped recovery record under the config root
before commit/spawn, publishes each child group after spawn, and records terminal cleanup before gate
release. On Windows the same protocol uses the native job-store backend's pinned canonical ancestry,
private DACLs, bounded regular-file reads, file flush and handle-bound publication. Uncertainty is
durable before commit; each installer/verifier Job name is armed before native creation. Its primary
PID and native creation FILETIME are published after start. `src/codex/windows-cli-recovery.ts` opens only that random global Job
for query and verifies the original process lifetime is terminal. Only the ntdll statuses for an unknown name and an unknown PID
mean absence, never `GetLastError`. `src/codex/windows-cli-recovery-guardian.ts` starts a separate observer after Job assignment and before primary resume. It inherits only a query-only Job handle and a pre-opened private proof file;
it cannot terminate the installer. Only zero Job members permits its flushed terminal proof. This
proof is also required after restart: name disappearance alone cannot prove descendant termination.
An observer that dies or fails leaves its armed evidence fenced for a restart. Normal settlement also
joins the observer before staging cleanup, for at most 60 seconds counted from the end of the child, whose
own deadline does not include that wait. An observer that ended with an error does not change the result,
because the updater has seen the end of the child itself; one that does not end in time, or whose state
cannot be read, makes the result ambiguous and keeps the lock, also when the observer ends later: nothing
releases such a lock by itself. If the recovery record cannot be armed before a child is created, no process
exists, so the lock and the record are released; before npm the result is then refused. Removing the staging
folder is tried three times with all checks repeated, and only then leaves the lock.
`src/cli/doctor-codex-update.ts` lets `ocx doctor` name a leftover lock and open records with the steps to clear them. It
removes nothing, because a lock without a record can belong to an update that is still preparing. A permission check that ran out of time is reported as `permission_check_timeout` once nothing is retained. The log names the step and a fixed code for each of these; when `OPENCODEX_CODEX_UPDATE_TIMING=1` is set or `OCX_DEBUG=1`/`OPENCODEX_DEBUG=1` is set on Windows, `src/codex/cli-update-windows-timing.ts` also emits one single-line, path-free stderr timing summary per Windows plan/apply scope (nesting plan inside apply without duplicate lines) while remaining a zero-internal-import leaf module.
`src/codex/cli-update-recovery-cleanup.ts` removes the records of finished updates once, five seconds after OpenCodex starts, except for the newest five. It goes through the same private folder and file checks as the writer. A
record goes only when all its files are of a known kind and were read, it says that it is finished, and the process that wrote it is gone; a reused process number keeps it, unless it is the own number and the record is older than this process. Each file is removed only while it is still the one that was read, and the
deciding file goes last, so an interruption leaves a finished record. Nothing is removed while an update runs in this or another process. A check that meets a record which is being removed looks again and counts it as absent once
all its files are gone.
The observer loads the module of `Add-Type` by its path below `$PSHOME`, since finding it by name with the
empty analysis cache took over 20 seconds, and falls back to the name. Its HOME/profile/AppData, compiler temp and PowerShell analysis-cache paths all
resolve inside that private staging root. Access/query failure, missing identity and
unproven armed or partial publication remain fenced. Parent admission additionally requires owner-process
absence; same-process closed-worker recovery first seals its exact generation against another spawn.
No recovery probe signals an installer. Terminal markers release only the proven token; alias homes
read the same canonical store. The native-child restart regressions live in
tests/codex-integration/codex-cli-update-windows-recovery.test.ts.
Starting the verifier first resets the child publication and durable record to armed, so an old
installer group's exit cannot clear a new verifier. Parent admission checks these records after restart:
terminal records permit admission; child records require both parent-process absence and whole-group
absence. Parent recovery creates a missing store under the same trusted ancestry/private-permission
policy and durably publishes its exact token's terminal marker before releasing admission, including
the config parent's new directory entry. A late arm for a token with a verified marker is a no-op;
markers also shadow an already interrupted publication and resolve that owner's partial precommit record.
After restart, a complete terminal pending write from either publication path is recognized without
renaming or changing the job receipt. It must pass the same private/no-follow file checks, name the exact
token, carry a null child group, and match the published record's parent identity when present. Fresh
parent absence and any published child's whole-group absence are required. Every unshadowed pending
file must independently satisfy these checks; malformed, armed, foreign or unsafe evidence stays fenced.
On Windows, a complete pending child may instead replace its published armed authority through the
same protected flush, ACL verification and atomic rename path, retaining the pending file until rename.
Both records must match token, parent
PID and Job name; the armed PID/creation time must be null and the child identity complete. Publication
requires parent absence, a matching terminal guardian proof, exact child lifetime absence/reuse and a
fresh absent/zero-active Job check. Any read, validation or publication failure keeps admission fenced.
Guardian death before terminal proof remains fenced, even when the primary and named Job are absent.
Admission re-probes non-terminal lifetime evidence on every attempt, so later group exit is observed
without retaining a pre-restart observer or caching a stale refusal.
Absent recovery history admits ordinary callers, including a symlinked config home or ancestor.
Existing evidence is read through the canonical home target with its trusted ancestry; a linked recovery
store, unsafe target, or evidence that becomes unreadable stays fenced. Updater mutation eligibility
retains its stricter canonical/no-alias policy. EPERM, unrelated malformed/partial records,
and an armed record without a safely reconcilable child stay closed for
operator inspection. PID reuse can delay recovery but cannot prove absence. The protected durable job
ledger keeps its existing ambiguous result; fence recovery neither retries installation nor converts it
to success. Abandoned installation-prefix leases and staging after process death are not reclaimed by
this admission recovery. Old jobs lacking recovery records retain their existing unknown-state projection.
Unrelated config writes, account operations, model requests, existing session interrupt/close and
arbitrary subprocesses are not gated. The gate claims nothing about processes the parent does not own:
an external installer, a handoff helper's delayed descendants, or an OS-level snapshot race stays the
documented residual it always was.

`bin/ocx.mjs` includes the proof-bound Codex candidate snapshot for the published `start` command as well as the updater commands; this makes the production management plan work without accepting request-supplied candidate evidence. `src/codex/cli-update-inspection-context.ts` is the shared bridge from that Node snapshot to the installer inspector. Direct Bun/source launches have no trusted candidate and fail closed; neither path reconstructs write targets from display data. `src/codex/cli-update-job.ts` owns the bounded durable admission ledger shared by CLI and management. Request IDs are scoped to the protected config root and payload digest; exact retries return the same opaque job, conflicts refuse, and a full ledger refuses new admission. Every store operation requires a canonical same-owner config parent with safe write permissions and canonical ancestry to filesystem root; each ancestor must be owned by root or the current user, and shared-writable ancestors are refused unless root-owned and sticky. Only confirmed apply admission may create one absent config-root level, which is revalidated as owner-private. Plan and status reads never create it, and an existing root must pass the same canonical/no-link checks. This path-based ancestry check prevents untrusted other-user writable ancestors from redirecting store operations; it does not defend against concurrent tampering by the same user or root. Atomic updates use a private same-owner POSIX directory, no-follow reads and a short exclusive lock. Unresolved records are not expired. An in-process generation and revision own completion writes; after restart a queued/running record projects as `ambiguous` with `owner_state_unknown`, without claiming the old owner stopped. A `retained` lease state requires an execution reason that proves acquisition and intentional preservation; synthetic job errors, unverified release and release exceptions project as `unknown`. The path-free DTO separates owner state, installer child state, lease retention and overall lifetime uncertainty with fixed outcome/reason/cleanup codes.

A dashboard apply that reports `applied` clears the parent process runtime memo before
publishing the result. The next active settings read refreshes even when the CLI path stayed the same.

`src/cli/codex-cli-update.ts` records confirmed CLI apply in that ledger and exposes `status <job-id>` from the same protected record, without requiring a GUI token. `src/server/management/codex-cli-update-routes.ts` exposes a proof-bound read-only plan, confirmed apply from a current paired dashboard session on trusted-loopback ingress, and authenticated status. Apply requires both `hasHumanDashboardSession` and `sessionControl.isPaired`; an automatically issued loopback session, remembered-admin session, raw admin token or Tailscale-identity session does not suffice. Origin, CSRF and `confirmed: true` checks remain required. Plan and job reads use ordinary management admission. HTTP apply returns after durable admission; disconnect does not cancel the worker. Dashboard display data is never accepted back as a candidate, prefix, executable or managed-selection attestation. The dashboard consumer is `gui/src/pages/codex-cli-update.tsx` (Codex → Codex CLI, #2811) over `gui/src/codex-cli-update-api.ts`: Check reads the plan only on request; Apply is offered only when `applicable`, `refusal === null` and a `planId` are present and the operator ticked the confirmation, and posts exactly that `planId` with one `requestId`, resent only after `job_store_busy`, `admission_failed`, a network failure, or a 403 that the operator resolved by pairing; the ledger returns any job already admitted for that id and plan, so a resend cannot admit a second job. `idempotency_conflict`, store refusals and any other refusal are final for that attempt. A new Check or another server discards the plan, the confirmation and the `requestId`; a session change clears the confirmation. A stopped poll re-enables Check. The job is polled until its status is final with no active owner; `job_not_found` stops, five consecutive unreadable reads stop with the CLI `status` command, and an ambiguous result is never retried. The local form pairs the shared session used by the update routes. Pairing clears confirmation without resubmitting. A pairing refusal offers a terminal command only when the worker reports `terminalApply: true` for an applicable launcher-backed plan with no open update. A connected Child shows a notice and makes no request, because its machine listener refuses `/api/codex/*` and its shared base is the Home. gui/tests/codex-cli-update-api.test.ts and gui/tests/codex-cli-update-panel.test.tsx cover it. tests/server/persistent-dashboard-consent.test.ts covers refusal and a genuinely issued-and-redeemed local pairing session reaching one apply admission without running an installer.

A pairing that satisfies this route requires the configured literal `127.0.0.1` or `::1` loopback origin, as described in [Standalone pairing delivery](remote-link.md#standalone-pairing-delivery). A `localhost` alias or connected-client role cannot obtain that local pairing authority. A wildcard bind can pair a loopback browser, but its session is not trusted loopback ingress, so this route still refuses it; remote pairing does not bypass trusted-loopback ingress. A Desktop-bound Windows plan can be applied only from the paired dashboard. Pairing establishes protected-home write authority, not human identity or a boundary against unrestricted same-user or elevated processes.

On Windows, `src/codex/cli-update-job-store-windows.ts` maps the same ledger contract onto NTFS handle semantics and the public admit/read/finish API in `src/codex/cli-update-job.ts` dispatches to it asynchronously. Each ancestor from the volume root is opened relative to its already-held parent — never a re-parsed path — and refused on any reparse attribute, then evaluated under the "trusted-ancestry" ACL policy (owner is the serving token or SYSTEM/Administrators/TrustedInstaller; untrusted grantees may hold read and, on admin-owned ancestors only, broad create-only rights). The config-root parent and a pre-existing config root are verified under the "write-private" policy and are never rehardened; only a directory the call itself creates is icacls-hardened and held to the strict "private" rule. File identity is the volume serial plus 128-bit file ID with single link and no pending delete, the dev:ino analog. Ledger writes go through a private hardened temp that is byte/ACL/identity-verified, renamed while its handle is held, re-read through the published name, and flushed at the directory. The admission mutex is a mkdir lock plus an owner record released only while both held pins still show this call identity and content, so a leftover lock blocks later admission exactly like POSIX. ACL snapshots are taken per phase through the shared bounded PowerShell read in `src/lib/windows-owner-acl.ts` (async variant), not per path. Pins bind each object to its verified state for the operation and the private DACL confines writers, but this is not a proof against concurrent mutation by the serving account or an elevated process, which sit inside the trust boundary as on POSIX. The backend is x64-only; cross-account (other-SID) and ARM64 behavior are unverified.

The job ledger continues to use the serving-account ACL policies from
`src/lib/windows-owner-acl.ts`, which [reads in the process first](config-ownership.md#checks-that-read-in-the-process-first). The machine-only policies are for
[Windows Desktop scheduler discovery](ops/desktop-supervision.md#windows-desktop-service-runtime).

The existing-ancestor policy ignores inherit-only templates; it never authorizes creating a child
under that ancestor. Every direct creation parent uses "write-private" or the stricter "private"
policy, rejecting untrusted inherit-only write/create grants before mkdir. This preserves a protected descendant under a volume
root with broad child templates while refusing the same template on the actual creation parent.

Apply-authority disposal requires successful identity/token-fenced delete-on-close of both original
lock objects, zero remaining pins and no staging. A replacement at the pathname neither proves nor
prevents this owner's disposal; failed deletion or close retains its Worker execution token.
Apply-authority release checks held identity before and after its ACL read. An ACL-only failure
still attempts deletion through the original token-fenced pins and reports a failed release verdict.
That verdict alone does not retain the Worker: proved resource disposal permits closure and a later apply.
Identity failure preserves the lock while closing pins. Repeated release cannot affect a later owner.

Each successful handle-relative `relOpen` registers its handle exactly once before returning it;
callers use that already-owned handle without wrapping it in another `keep` registration.
This applies to config/store pins, read/write/published leaves and lock/owner pins, so disposal
does not revisit a stale duplicate registration after the original handle has closed.

An execution invocation reserves its admitted generation before asynchronous admission or
running-record publication; only that invocation releases the reservation after a failed begin.
Competing deliveries cannot clear the live owner's completion authority. An unpublished verified
ledger temp is deleted through its held handle before close. Successful rename disables that
cleanup permanently for the invocation, including failures during published-name readback or flush.
The store checks the held ancestors and config root against the normalized DOS long name with
the same comparison used by `src/codex/windows-installation-files.ts`; 8.3 aliases refuse before
ledger access, and a missing config root is created only beneath an already canonical held parent.
ACL hardening and descriptor reads use extended-length command targets, including recovery
publication, ledger temps, admission locks and apply leases. Native pinning and alias comparisons
retain canonical long DOS paths; command spelling does not admit an aliased mutation root.

An ACL-query timeout fails closed without accepting a late result. Its PowerShell child may still hold transient handles while termination settles, so lock cleanup may fail and retain a busy mutex;
the store does not automatically reclaim that leftover lock. Filtered-token behavior is also unverified.

The async Windows ledger stays in the parent realm: CLI/HTTP await admission and status reads, and one generation-fenced callback dispatches the Worker. The store/Worker regressions in
tests/windows/windows-codex-cli-job-store.test.ts cover stale completion refusal and an unknown still-live fixture Worker whose persisted child/lease state remains unknown. The production-entry case
refuses the null proof-bound snapshot in the enabled Windows lane; neither store case claims a successful Windows installation.

The ledger holds at most 64 jobs. At capacity, admission removes the oldest jobs until 32 are left, in the same locked write that adds the new one. A job goes only with a proven end: `applied`, `not_applied` or `refused`, no
retained lease, no cleanup error, not owned by this process, and more than 24 hours since `updatedAt` (an unreadable or future time keeps it). So a repeated request returns its job for at least 24 hours; after that it can count as
new and must still pass the plan check. Jobs do not name their recovery record, so all of them stay while the records refuse admission. The records are read before the second locked attempt, so an update that arms its record in between does not keep these old jobs; its own job always stays. If none can go, admission refuses with `store_full` and writes nothing; `ocx doctor` reports
the full list through `readFullCodexCliUpdateJobList`.
`src/codex/cli-update-job-execution.ts` allows at most eight worker start/completion lock attempts,
with asynchronous 25 ms waits and no stale-lock reclamation. HTTP admission reports `job_store_busy`
with status 503 and `Retry-After: 1`; permanent admission failures do not advertise a retry delay.
Engine exceptions and uncertain Worker dispatch produce `job_result_unknown`; persistence retries keep the same actual result.
Transient completion-write failures have the same bounded retry budget. Permanent failure reports
`job_result_persistence_failed` while retaining the computed result in the error; it does not establish durable completion.
CLI apply prints that failure with the admitted job ID, normalized outcome/reason, lease retention and fixed cleanup codes
in both human and JSON output, and exits 1. It never publishes raw result/error fields or reruns the installer to recover the receipt.
Unknown result/cleanup codes are normalized to fixed-code uncertainty before writing, so they cannot poison later reads.
Unsupported prefixes and unavailable lease storage are distinct from a held installation lease.
Missing/unreadable CLI job status has a structured `job_unavailable` JSON error and a nonzero exit.
CLI apply exits 0 only for an `applied` job; other outcomes and pending duplicates exit 1, including JSON output.
Failed lock initialization rolls back only the fresh directory and partial owner file whose identities this call proves;
replacement identities or unprovable ownership remain fail-closed. Fully initialized locks retain token-fenced cleanup.
