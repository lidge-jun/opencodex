# Verified remote update of macOS Desktop-owned Link Children (#9395)

Status: B (A-gate r1 dispositions in section 8) — class C4 (remote install/update over the Link, public JSON contract additions).
Base: `origin/dev` @ 70d3753c2 (includes #9440, 53929ffc5c).

## 1. Today

- `ocx link update --link-id <id> --yes` on a macOS Desktop Child: the Child's `ocx update --plan` says
  installer `desktop-app`, `canApply:false`, reason `desktop-app-owned`. `classifyChildUpdatePlan`
  (src/link/child-update-contract.ts:143) picks `desktop-request` only when `ctx.desktopUpdateRequest`, which
  src/link/child-observe.ts:101 reads from the peer feature `desktop-update-request/1`. No build has ever served that
  feature (src/remote/features.ts), so the route is always `owner-action` and the item ends `owner-action/desktop-app-owned`
  (exit 6). Even with the feature, src/link/child-ops-runners.ts:250 maps `desktop-request` to `owner-action/desktop-app`
  (the slot 080 of 261111_link_child_updates reserved for a Tauri file request that was never built).
- #9440 ships `ocx update --desktop [--check] [--json]` on macOS: feed → signature (embedded key) → published
  SHA-256 → Info.plist id/version → `codesign --verify --deep --strict` + Team ID → RENAME_SWAP under a lease and
  journal → owner-checked runtime restart, `ocx.desktop.headless-update/1` with `capability`. It installs whatever
  version the feed announces; it has no version pin.

## 2. Design decisions

D1 — **The capability signal is the Child's own headless document, read by the Home's observe; not a peer feature.**
A peer feature is a build constant sent on the relay challenge; the capability depends on this install (bundle
writable by the account). A per-install feature would also break compatibility: src/link/compatibility.ts:120 marks
every Child feature the Home does not serve as `degraded` "Upgrade the Home", which an npm Home of the same
release would then report. So: when the plan row is `owner-action/desktop-app-owned` on a POSIX Child, observe sends
one more gated read-only command, `ocx update --desktop --check --json --version <home>` (60 s, 64 KiB), and the
route becomes `desktop-request` only when that document says: platform `macos`, installKind `app-bundle`,
`capability.supported` true, `capability.elevation` `not-required`, outcome `available`, targetVersion
equal to the Home's version. The dead peer-feature input is removed (the classifier keeps its `desktopUpdateRequest`
flag; observe now sets it from D1's verdict).

D2 — **Never ahead of (or behind) the Home: a version pin on the Child.** 000_plan/080 of 261111_link_child_updates
record the owner rule that a Desktop Child installs only "its own signed update whose version equals the Home's".
The headless CLI gains `--version <strict semver>` (check and apply): right after the feed is parsed, a published
version that differs ends `refused`, reason `version_mismatch`, exit 1, before any download. This closes the
check→apply race (a release published between observe and apply). Older #9440-era CLIs reject the unknown flag
(usage, exit 64), which D1 reads as "not capable", so no unpinned apply is ever sent. Downgrade stays impossible: with
the pin, a target older than the install is `relation != newer` and installs nothing (existing headless rule).
Scope inside src/desktop-update: cli.ts arg parse + usage, headless.ts one comparison. The release lane is told.

D3 — **Consent and trust are the existing ones.** The apply travels over the link's pinned SSH channel through the
same gated script (`remoteGatedOcxArgv`, gate 2.97.0, posix only) that already runs `update --yes` for orchestrated
Children; the Home still needs `--yes` (CLI) or the operations route principals; identity is bound first by the
pinned `sync --expect-link` (runUpdateItem). The Home passes only its own version: no URL, artifact, key or
path. The Child resolves the feed, verifies and installs. Nothing consumes `updates: auto-when-idle` today, so
no automatic Desktop update starts from this change (manual jobs only).

D4 — **Success needs the Child's post-restart health.** An item is `succeeded` only for exit 0, outcome `updated` or
`runtime-replaced`, targetVersion = Home version and `runtime.version` = Home version (headless reaches that only after
`settleRuntime` saw the restarted runtime answer with the target), followed by the pinned sync (routing restore,
proves the new CLI runs). `installed-stopped` (no runtime), `old-runtime-serving`, `installed-restart-required` are
never success.

D5 — **Scope: macOS only.** Linux deb plans say `installer-unknown` + /usr/bin/ocx (`deb-managed`), Windows apply is refused
by D20 and owned by the Windows lane (#8938): a desktop-supervised deb Child does reach the probe (A-gate r1 #2) and stays non-applying because D1 accepts only platform `macos`; Windows is never probed. Noted
in the PR.

## 3. Wiring table

| Layer | File | Change |
|---|---|---|
| Child capability (CLI) | src/desktop-update/cli.ts | `parseHeadlessArgs` accepts `--version <semver>` once; usage string |
| Child capability (core) | src/desktop-update/headless.ts | `options.expectedVersion`: mismatch → refused/version_mismatch before download |
| Contract (Home copy) | src/link/child-desktop-update.ts (NEW) | strict parser of `ocx.desktop.headless-update/1` (known keys type-checked, unknown keys ignored, closed outcome set); argv builders (check, apply); `classifyDesktopCapability`; `mapDesktopApply`; `runDesktopUpdate` |
| Home observe | src/link/child-observe.ts | after a POSIX `desktop-app-owned` plan: run the check, reclassify; drop the peer-feature read |
| Home routing | src/link/child-ops-runners.ts | line 250: POSIX `desktop-request` → `runDesktopUpdate`; Windows keeps `owner-action/desktop-app` |
| Job item | src/link/child-ops-types.ts | optional `desktop: { outcome, artifactSha256, runtimeVersion }` |
| CLI JSON | src/cli/link-child-ops.ts | `validateChildJob` keeps a well-formed `desktop` block (older CLIs drop it: tolerant) |
| Docs | structure/remote-link.md, structure/ops/desktop-supervision.md, docs-site guides/remote-link.md + reference/cli/lifecycle.md (English), skills/ocx/references/05_remote_hub.md | route, reasons, pin, evidence block |

## 4. Contracts

Check (observe, read-only): gated `update --desktop --check --json --version <home>`. Verdict (closed tokens; remote
text is never stored or echoed):

| Child answer | Route / reason |
|---|---|
| no run, gate refusal, invalid framing or document, exit/doc mismatch | `owner-action`/`desktop-app-owned` (unchanged) |
| `unsupported-installation`, `capability.supported` false, platform ≠ macos (any `usage` keeps the row above) | `owner-action`/`desktop-headless-unsupported` |
| `capability.elevation` `unavailable` | `owner-action`/`desktop-elevation-required` |
| `refused`/`version_mismatch` | `none`/`target-mismatch` (as an orchestrated plan with another target) |
| `old-runtime-serving` | `owner-action`/`desktop-runtime-stale` |
| `up-to-date` with installedVersion = Home | `none`/`up-to-date` |
| `available`, target = Home, macos/app-bundle, supported, not-required | `desktop-request`/`desktop-app-owned` |
| anything else (feed failed, refused feed_*) | `owner-action`/`desktop-check-failed` |

Apply (runner, after identity sync + fresh observe): gated `update --desktop --json --version <home>`, bound 1 740 s + 120 s grace (feed +
artifact acquisition total 20 min, codesign, 240 s runtime deadline) ; SSH spawn failure → `failed/ssh-spawn-failed`;
timeout or runner error → `uncertain` + `pendingUpdateRecovery` (not re-sent by this item; see section 8 #8). Gate framing as `classifyUpdateApply`.

| Headless outcome (exit must equal doc.exitCode) | Item |
|---|---|
| `updated`/`runtime-replaced`, exit 0, target = runtime.version = Home | pinned sync → `succeeded` (or `succeeded/post-update-sync-failed`), observation installedVersion = Home |
| `up-to-date`, exit 0 | `up-to-date` |
| `installed-stopped` | `owner-action/desktop-runtime-not-running` |
| `old-runtime-serving`/`installed-restart-required` | `owner-action/desktop-runtime-stale` |
| `refused` + `version_mismatch` | `refused/desktop-version-mismatch` |
| `refused` other (signature, SHA-256, feed source, codesign/plist refusals) | `failed/desktop-verification-refused`, suppressTarget |
| `rolled-back` from the applier | `failed/rolled-back`, suppressTarget, pinned sync |
| `rolled-back` + `interrupted_update_undone` (earlier run undone, nothing new) | `refused/desktop-interrupted-update-undone` |
| `installed-version-mismatch` | `failed/desktop-installed-version-mismatch`, suppressTarget, pinned sync |
| `failed` exit 1 (download, before install) | `failed/desktop-update-failed` |
| `busy` | `busy/update-in-flight` |
| `elevation-required` | `owner-action/desktop-elevation-required` |
| `usage`/`unsupported-installation` | `owner-action/desktop-headless-unsupported` |
| `recovery-required` | `owner-action/desktop-recovery-required` |
| exit 3, invalid document, any other outcome | `uncertain` (`desktop-outcome-uncertain` / `contract-output-invalid`) + `pendingUpdateRecovery` |

Every item that parsed a document carries `desktop: { outcome, artifactSha256, runtimeVersion }` (sha256 64 hex or
null: set by headless only after signature and published SHA-256 verified; `updated` additionally means the Info.plist,
codesign and Team ID checks passed and the swap committed; runtimeVersion strict semver or null).

## 5. Tests (failing first on origin/dev)

All with fake SSH runners/documents; no real HOME, peers, services or app bundle.
- tests/clients/link-child-desktop-update.test.ts (NEW): parser (exact types, closed outcome, oversize, multi-line,
  unknown keys ignored, wrong schema), check verdict table, apply mapping table, argv shape (posix only, Windows
  refused, pin present, no URL), runner: success requires runtime.version = Home + sync; installed-stopped not success;
  timeout → uncertain + recovery record; verification refusal → suppressTarget.
- tests/clients/link-child-observe.test.ts: capable macOS Child → `desktop-request`; older Child (usage/garbage) →
  `desktop-app-owned` with exactly one extra SSH call; Windows never runs the check; the peer feature no longer flips the
  route (the two existing cases that injected it change: the feature was never served).
- tests/clients/link-child-ops-runners.test.ts: the "desktop request" row (posix) now runs the Desktop apply; the H4
  Windows case keeps `owner-action/desktop-app`.
- tests/update/update-desktop-headless-*.test.ts sibling: pin mismatch refuses before any artifact fetch (check and
  apply), pin equal proceeds, `--version` parse (missing value, invalid semver, repeated → usage).
- tests/cli/cli-link-child-ops.test.ts: `validateChildJob` keeps the `desktop` block and rejects a malformed one.
New files registered in scripts/test-layout + tests/fixtures/test-layout-expected shard.

## 6. Verifiers

| Command | When |
|---|---|
| focused: the files above + link-child-update-contract, link-gated-ocx-argv, link-child-ops-engine, update-desktop-headless-* | red on base, green after |
| `bun run typecheck` | after B |
| `bun run test:changed`, `bun run structure:check`, `bun run skill:surface:check`, `bun run privacy:scan`, file-size + test-layout guards | C |
| `cd docs-site && bun run build` | C |
| CI `ci:full` on the exact head | C |

## 7. Risks

- SSH drop mid-apply: the Child's ocx may be killed between journal steps; the next apply under the lease finishes or
  undoes it (#9440 journal), the Home records `uncertain` + `pendingUpdateRecovery` and never re-sends.
- Observe cost: one extra SSH call and one feed fetch (≤256 KiB) per Desktop Child check.
- The feed serves only the newest stable release: a Home on another version shows `target-mismatch` for Desktop Children
  until the versions meet (the owner's "equals the Home" rule).

NOT RUN by design: a real update between two machines (would touch a real install).


## 8. A-gate round 1 (Grok 4.7, FAIL) and dispositions

| # | Finding | Disposition |
|---|---|---|
| 1 P1 | 30-minute apply bound vs three 20-minute fetch caps; CLI update item budget sized for 900 s | Each `acquireBounded` call is capped at 20 min; the feed and the `.sha256` sidecar are at most 256 KiB / 64 KiB under a 30 s idle timeout, so the artifact dominates. SSH bound `DESKTOP_APPLY_TIMEOUT_MS` 1 740 s + 120 s grace; a slower apply ends `uncertain` + `pendingUpdateRecovery` (the Child's journal finishes or undoes it under the lease). `CHILD_ITEM_WAIT_MS.update` 2 100 s → 3 000 s with the sum in its comment (30 + 180 + 60 + 60 + 1 860 + 750 = 2 940). |
| 2 P1 | A desktop-supervised Debian Child is `desktop-app-owned` and reaches the probe; Windows must not build the check | Corrected D5: such a Child is probed; its `platform: linux` document maps to `desktop-headless-unsupported`, never `desktop-request` (test). Observe runs the check only when the resolved platform is `posix`. |
| 3 P1 | A failed check must not replace a successful plan observation | `desktopRoute` catches argv and runner errors and keeps the plan probe with `owner-action`/`desktop-app-owned` (test: timeout, gate refusal, garbage, exit mismatch). |
| 4 P1 | Exit-first matching hides `recovery-required` and suppresses a clean undo | The mapper switches on the outcome first: `recovery-required` (exit 3) is `owner-action`; `interrupted_update_undone` is matched before other roll-backs and not suppressed (tests). |
| 5 P2 | `usage` row inconsistent | Any `usage` (orchestrated `{"error":"usage"}` from 2.97.0–2.100.3, or a #9440 headless usage document) keeps `desktop-app-owned` at check time; `desktop-headless-unsupported` only for `unsupported-installation`, `capability.supported === false` or a non-macOS platform. At apply time (not reachable after a passing check) `usage` is `owner-action`. |
| 6 P2 | Apply `up-to-date` without installed = Home | `up-to-date` only when `installedVersion === home`; otherwise `refused`/`downgrade-refused` (with the pin, the only way left is an install newer than the Home) (test). |
| 7 P2 | `version_unknown` and `swap_unsupported` are not verification failures | `swap_unsupported` → `owner-action`/`desktop-swap-unsupported` + hint; `version_unknown` → `failed`/`desktop-version-unknown` without `suppressTarget`; suppression kept for signature, SHA-256, feed, bundle identity/version, codesign and signer refusals (tests). |
| 8 P2 | "Never re-sent" overstated | Corrected: the runner never re-sends within the item; `pendingUpdateRecovery` is a record for the not-yet-built recovery sweep, and a later manual `ocx link update` may run again (the Child's lease and journal serialize it). |
| 9 P2 | Tests, locale docs, layout registration | Tests added for every branch above; both new `tests/clients` files registered in `layout-clients.json` and `test-layout-expected.json`; the headless pin cases live in the existing `update-desktop-headless-contract` file. English docs updated; the eight locale copies of the two pages are not edited here: they gain no contradiction (the new flag is optional and the guide's sentence on updates stays true) and the PR records the drift. |
