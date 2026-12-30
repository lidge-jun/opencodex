# Test Sandbox Cleanup

## Windows runtime namespace

`src/codex/user-identity.ts` keys runtime namespaces on the effective SID and environment-independent
LocalAppData. `src/codex/windows-local-appdata.ts` calls `SHGetKnownFolderPath` in-process on Windows
x64, loading Shell32/Ole32 from the OS-resolved system directory. It uses `KF_FLAG_DEFAULT_PATH`
and a null token, bounds UTF-16 decoding, and frees the allocation even when the API fails.
`src/codex/windows-current-sid.ts` reads the effective SID the same way: `OpenProcessToken`,
`GetTokenInformation(TokenUser)` and `ConvertSidToStringSidW` from the same system directory,
with a bounded SID read, `LocalFree` and `CloseHandle` on every exit. A cold PowerShell start
cannot breach the lookup budget on x64 because no child process starts (#7544).
Unsupported FFI retains the bounded trusted PowerShell helper; native API failures refuse.
`src/lib/windows-native-principal.ts` reuses that token reader for the ACL identity pair and
translates its live SID with `LookupAccountSidW`, preserving native UTF-16 account/domain names.
`scripts/build-standalone.ts` embeds the principal resolver inside the CLI update worker so compiled Desktop jobs can perform the same ACL checks. The async resolver runs native work in `src/lib/windows-native-principal-worker.ts`. Callers have
independent monotonic deadlines while one shared job stays owned through Worker closure. Expired
results do not enter the identity cache or the ACL timeout memo. The sync resolver rejects an
elapsed budget before caching; unsupported architectures retain the trusted PowerShell helper.
Token, SID allocation and DLL cleanup finish before the Worker posts its result and exits.
`USERPROFILE` and `LOCALAPPDATA` never choose this root. Runtime canonicalization/reparse checks
and the Bun test lock's required ACL hardening remain separate admission checks.

## Bun test lock generations

`scripts/test-run-lock.ts` serializes updated runners' authoritative acquire, stale
retirement, same-run/inherited member registration and owner release through
`scripts/test-run-lock-gate.ts`. A synchronous `BEGIN IMMEDIATE` holds the gate
through liveness checks and filesystem changes; polling and callbacks run outside.
The gate is the permanent `${lockPath}.gate.sqlite` sibling. It is never renamed,
unlinked or PID/mtime-reclaimed. The existing effective-user runtime/ACL boundary
protects it; redirected and hardlinked gate paths are refused. SQLite owns its
file descriptors, with no separate filesystem open/close of the gate inode.

Acquire retries SQLite busy within its existing bounded wait. Synchronous owner
release retries the gate in bounded slices under a ten-second elapsed deadline,
then fails without deleting the canonical lock. Process death releases the
gate's OS lock. The next runner applies
the existing conservative process-start/PID/member evidence to directory state.
Owner publication probes before exposing a new directory; failed publication
never recursively deletes through the current canonical path. Retirement checks
directory identity and owner contents before and after quarantine rename. An
unexpected displaced object is preserved rather than restored over another owner.
The quarantine rename retries an `EACCES`/`EPERM` refusal inside the gate for two
seconds while the generation is unchanged: Windows refuses to rename a directory
while any process holds a file in it open, and giving up the gate on the first
refusal handed the retirement the holder had already decided to the next waiter.
Waiters read `owner.json` outside the gate only to announce the wait or explain a
timeout, never on every poll, so they do not cause that refusal themselves.
Only the original owner capability releases a generation; joined release is a no-op.

The canonical name, version 1 owner records, member names and legacy live-PID veto
remain compatible. This does not stop an old in-flight executable that ignores the
gate and already decided to rename/delete a previous generation. Finish pre-update
test runners before upgrading; metadata compatibility is not mixed-version race
freedom. `tests/ci-workflows/test-run-lock-generation.test.ts` exercises private
paths, delayed generation transitions, member/release ordering and gate-holder death.

## Sandbox lifecycle

`scripts/test.ts` removes inherited live credential keys, `OCX_SERVICE`, and the markers from
`src/lib/supervisor-markers.ts` before spawning test processes. Bun 1.5.0 can pass its startup
environment to children spawned without an explicit environment. When Bun loads `tests/preload.ts`,
the preload refuses to run tests if any of those keys are present. Use `bun run test` or unset
inherited keys. Remove the listed keys from any dotenv files Bun loads, including `.env.test`,
because Bun can load those files again in the test process. Both paths match names
case-insensitively on Windows and case-sensitively on POSIX.
`tests/ci-workflows/test-runner.test.ts` covers the scrub, bare-run refusal, and child inheritance.

The batch runner's per-process home isolation and live-home/service-manager guards remain active
because the preload installs them before the lock boundary. `tests/preload.ts` resolves cleanup
dependencies after home/lock admission and before test cases. Teardown awaits native-main startup
releases and config hardening, followed by the sandbox's registered ACL child reaps before removing
that root. Its synchronous exit fallback leaves an undrained root for ownership-checked stale
recovery instead of blocking child cleanup with removal retries.
`tests/ci-workflows/test-sandbox-cleanup.test.ts` pins that ordering with a delayed reap.

`scripts/test.ts` pins `OCX_OWNER_REGISTRY_DIR` beneath each sandbox's OpenCodex home,
including the sandbox created by the preload. It never inherits a host registry override.
Under the armed guard, `src/config/owner-registry.ts` also resolves an absent override
under the selected `OPENCODEX_HOME`, rather than Bun's cached startup home. Its resolver
rejects protected-home ancestors before reads, registration or retirement, including explicit
overrides and symlink aliases. Production keeps the shared default-home registry.
`tests/config/owner-registry-isolation.test.ts` verifies guarded child reads, writes,
retirement and fixture switches against a foreign startup-home record, plus production behavior.

Under the armed test-home guard, `src/service/state.ts` resolves service-state reads and
writes only within the selected `OPENCODEX_HOME`, including captured-home lookups. Bun
caches the startup home, so a legacy mirror resolved through `os.homedir()` would otherwise
be shared by parallel workers and serial fixture homes. Production retains the legacy
default-home mirror and migration lookup. `tests/service/service-state-isolation.test.ts`
plants a foreign startup-home record and verifies isolated reads, writes and fixture switches,
alongside the unchanged production mirror behavior.

The sandbox also pins the client homes that otherwise default to `os.homedir()`:
`CLAUDE_CONFIG_DIR` and `GROK_HOME` point inside its root and are never inherited, because
Bun's `os.homedir()` keeps the home it read at startup and a preload that only rewrites HOME
leaves them at the developer's directories. `scripts/test.ts` hands the developer's own Claude
directory to the guard as `OCX_REAL_CLAUDE_CONFIG_DIR`. `claudeConfigDir()` in
`src/claude/gateway-cache.ts` reads the current platform home variable (HOME, or USERPROFILE on
Windows), as Claude Code's Node runtime does. Under an armed process,
`assertNotRealClaudeConfigUnderTest` in `src/lib/test-home-guard.ts` refuses Claude agent sync,
gateway-cache writes, served-catalog invalidation and intercept `settings.json` writes into the
real Claude config directory, its default and the developer's override alike. Writers pass every
directory they touch, so a sandbox child linked into the real directory is judged by its target;
protected roots resolve at check time and compare case-insensitively on macOS and Windows. That
directory is also a protected removal tree.
`tests/claude-integration/claude-config-home-isolation.test.ts` pins each layer.

The write guard arms without the preload too. Bun reads `bunfig.toml` from the current working
directory, so `bun test` started outside the repository loads no preload and keeps the real HOME.
`isTestHomeGuardArmed()` therefore also arms when the entry module (`Bun.main`) has a Bun
test-file name, and publishes `OCX_TEST_HOME_GUARD=1` so the processes it spawns inherit the arming. No
production entrypoint has such a name, and `NODE_ENV` is never consulted. An explicit
`OCX_TEST_HOME_GUARD=0` disarms, which is how a case exercises a production branch. Such a run
refuses OAuth, Codex account-pool, refresh-intent, `auth.json` and config writes instead of
sandboxing them; `tests/ci-workflows/test-home-guard-unpreloaded.test.ts` drives each one from a
cwd without `bunfig.toml` against a fake real home, and checks that a plain `bun` process still persists (#7407).

`tests/helpers/test-sandbox-cleanup.ts` exposes case-scoped lifecycle ownership: cancellation
starts listener stops while owned asynchronous work settles, and repeated close/stop calls share
one promise. After teardown starts only the lifecycle's own abort reason is absorbed; any other
error, including a foreign AbortError, still fails its case. Callers settle that lifecycle before
draining producers/reaps and restoring or removing a home. The helper does not replace
fixture-specific cleanup or claim OS ACL coverage for synthetic tests.
The response-state stalled-runner child proves queue settlement while its synthetic runner remains held, then releases and drains that work before removing its home.

The CC-Switch fixtures in `tests/providers/cc-switch-import.test.ts` close connections with
uncached prepared statements using `Database.close(true)`. This finalizes those statements and
releases Windows file handles before unlinking hard-link aliases or removing the fixture home;
cleanup does not depend on garbage collection. The real-home removal guard remains in force.

`tests/helpers/fixture-teardown.ts` owns management-auth, OAuth live-update, Codex quota-auto-refresh
case roots (`tests/codex-integration/codex-quota-auto-refresh.test.ts`), and Anthropic instance
root removal (`tests/helpers/anthropic-instance-fixture.ts`).
It settles producers, then each root's config flights, closes the request-history SQLite index,
drains each root's ACL work, then asks `nativeMainOwnerHomesOpenAtOrBelow` whether a native-main
owner at or below the root is still open, acquiring (descriptor and SQLite handle held while its hardener
runs), waiting on a retry, or closing; only roots that pass both are removed. An open owner fails
that root at once with an error naming the owner home, without spending the removal retry budget.
A producer or history failure blocks every removal; a root-specific drain or owner failure
preserves that root while other ready roots can be removed. Removal failures do not stop later
roots. Environment restoration runs in finally, and the first failure is rethrown. Undrained roots
remain for run-level sandbox cleanup.
`tests/ci-workflows/fixture-teardown-helper.test.ts` verifies ordering and failure gating with injected
owners, and with a real owner whose hardener is paused mid-acquisition.

`tests/helpers/spawn-test-child.ts` owns behavior and warm-up children on the parent's live
event loop. It captures output continuously, kills at the child deadline, and bounds exit/pipe
observation with a separate five-second grace. Results distinguish deadline expiry, observed
exit (`reaped`) and pipe closure; an unobserved exit does not prove fixture handles were released.
The affected catalog/status/routing fixtures retain roots after timeout or unproven exit/EOF
for sandbox recovery rather than deleting against uncertain child handles. Explicit environments
are complete allowlists. Catalog tick children drain their config ACL
flights/reaps before normal exit. Child work deadlines remain separate from outer test budgets,
which reserve time for termination and teardown. The shared warm-up regressions exercise a live
interval after work completes and a descendant retaining stdout after its parent exits.

The completed-drain fixture in `tests/server/system-restart-ownership.test.ts` uses
`tests/helpers/restart-fixture-processes.ts` before loading the runner. On Windows each entry
joins a private Job before spawning; descendants inherit membership, including detached
replacements. Teardown kills through the held Job handle and requires zero active members.
The PID journal is diagnostic only. On POSIX a private stop file requests self-termination;
recorded creation identities are used only to observe exit, never to signal journaled PIDs.
The spawned parent's handle and captured output are joined before home removal; cleanup
failure retains the home. A controlled foreign process injected at a stale journal PID survives.
`tests/fixtures/restart-parent-ownership-runner.ts` journals process phases and captures the
fence probe's output continuously. Failure assertions include that evidence and the replacement
handoff log, including when the parent is terminated before its probe returns.
The fixture bundles the product graph once into the recognized source-launch entry before
spawning. Cold module resolution and transpilation count as setup, not handoff work. The
18-second handoff watchdog starts after spawn; bundling counts against the outer test budget.

## Git environment isolation

A test process can inherit GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the rest of git's
`--local-env-vars` from a hook, `git rebase --exec`, `git bisect run` or a
`--git-dir/--work-tree` wrapper. Every git command the suite spawns then runs against THAT
repository whatever its cwd: a fixture's `git init` reinitialises it (writing core.worktree when
GIT_WORK_TREE is set), `git config` writes its .git/config, and add/commit land in it. A shared
checkout once gained user.name/user.email from a fixture helper and a core.worktree pointing at a
deleted temp tree, which re-authored every later commit and broke `--show-toplevel` in every
linked worktree on that host.

- `scripts/git-repository-env.ts` owns the variable list (git's own `--local-env-vars` plus the
  numbered GIT_CONFIG_KEY/VALUE pairs). `createIsolatedTestEnvironment` drops them, so a wrapped
  `bun run test` starts every test process clean. `inspectChangedRun`, `structure-ssot.ts`,
  `file-size-ratchet.ts`, `check-arch.ts` and `repo-snapshot.ts` pass a scrubbed env. The snapshot helper
  runs Git for `check-test-roster.ts` and `check-baseline-tamper.ts` at the supplied root.
- `tests/preload.ts` deletes them from process.env and warns with their names. That reaches
  node:child_process and spread envs only: Bun.spawn / Bun.spawnSync without an `env` option keep
  the environment the process started with (Bun 1.5.0), so a bare `bun test` cannot be fully
  cleaned in-process.
- Hence every test-side git call passes an env from `tests/helpers/git-fixture.ts`:
  `fixtureGitEnv()` for throwaway repositories (no inherited repository, no system or global
  config, commit identity in GIT_AUTHOR_*/GIT_COMMITTER_*, so no fixture writes user.* to any
  config file) or `repositoryGitEnv()` for reads of this checkout (keeps the global config so
  safe.directory still applies). `initFixtureRepo` writes no config.
- `tests/helpers/git-config-guard.ts`, armed by the preload for each test file, compares the
  checkout's common .git/config bytes after every case and, when they change, asks git for
  core.bare, core.hookspath, core.worktree, user.email and user.name. A changed key fails that
  case by name (never by value); a missing or unparsable config is reported once. Limits: a change
  undone before the next check is invisible, another worktree's legitimate change to a guarded key
  fails one case per worker, and config.worktree is not watched.

Enforced by `tests/ci-workflows/test-git-isolation.test.ts`, whose fixture and script cases were
red against the pre-fix helpers.

## Network egress

`tests/preload.ts` installs `tests/helpers/network-egress-guard.ts` right after the home guard
arms (#8848). A full suite once sent fixture credentials to nine provider hosts through requests
that got past a mock: native WebSocket upstreams, `node:https` behind `src/lib/pinned-http.ts`,
and module-level quota and refresh fetches. The guard turns any such request into a local
connection failure, the same answer an offline runner gives.

- It wraps `globalThis.fetch`, `globalThis.WebSocket` and `net.Socket.prototype.connect`. Bun
  1.5.0 routes `net.connect`, `tls.connect`, `http(s).request` and `http2.connect` through that
  prototype method with Node's normalized `[options, callback]` array, so named imports of
  `node:http` are covered too. A refused WebSocket is redirected to a Unix path that does not
  exist, so it dispatches `error` and `close` without dialing.
- Allowed: loopback and wildcard addresses, `localhost` and `*.localhost`, the reserved `.test`,
  `.example` and `.invalid` names, Unix sockets, `data:`/`blob:`/`file:` fetches, and a fetch or
  WebSocket whose proxy is loopback. An explicit non-loopback proxy is refused whatever the target,
  and any other fetch scheme (`s3:`) is refused. Followed redirects are walked one hop at a time,
  because real fetch follows them internally past both hooks; every hop must pass, the final
  response keeps `redirected`, and `redirect: "manual"` / `"error"` callers are untouched.
  `allowOwnInterfaceAddressesForTest()` admits this machine's own interface addresses until its
  returned function runs; only `tests/server/loopback-listener-integration.test.ts` needs it.
- Child processes never run the preload. Pass `NETWORK_EGRESS_GUARD_PRELOAD` as `--preload` to a
  Bun child, or call `installNetworkEgressGuard()` first in a child entrypoint, as
  `tests/helpers/native-profile-startup-child.ts` and the children of
  `tests/codex-integration/codex-retained-root-serialization.test.ts` do.

Enforced by `tests/ci-workflows/test-network-egress-guard.test.ts`, whose refusal cases were red
without the preload line.
