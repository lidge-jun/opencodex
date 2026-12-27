# wp1: format, shape fields and the Windows floor

## Changes

MODIFY `.github/scripts/release-evidence.cjs`

- Replace `LEGACY_WINDOWS_SHARDS` and `windowsShardsOf` with `JOB_SETS`, `CI_SHAPE` and `ciShapeOf(policy)`, which returns `{linuxShards, macosShards, windowsShards, jobSet}`. An absent field gets its legacy value. Counts must be safe integers from 1 to 64, and `jobSet` a known number. Anything else throws `invalid ci policy <field>`, which no caller treats as "try the next run".
- `ciJobs(policy)` builds the job names from that shape. A non-object argument throws.
- `validateCiJobs(jobs, policy)` calls `validateJobs` and then rejects any `test|macos|windows N/M` job that is not required. `qualifies` treats that error as an ineligible run.
- `serializePolicies(policies)` writes `[`, one entry per line and `]`.
- `checkPolicyEntries(policies)` checks every entry: known kind and keys, version 1, relative paths, full blob IDs, its own workflow pinned, valid shape, no shape on `service`, the whole shape stated on every `ci` entry after the first one that does so, and no entry hidden by an earlier one whose pins are a subset of its own and whose shape differs. `resolve`, `check` and `service` run it before the first request.
- `checkPolicyText(text)` runs those checks and requires the canonical text. `policy-check` calls it before `checkPolicyFiles`.
- `checkPolicyFiles` also rejects a newest entry that no longer pins a file which any earlier entry of its kind pinned and which still exists.
- Rewrite the header comment that describes editing by hand.
- `assertPolicy` and its pins do not change.

NEW `.github/scripts/append-release-evidence-policy.cjs <ci|service> [field=integer] [+path] [-path]`

- Copies the newest entry of the kind, recomputes every blob ID, states all four shape fields for `ci` and appends one line. Prints each changed pin with its old and new blob ID and each added or dropped path. A dropped path gets a warning, because older revisions are then matched without it. It also prints the required job shape, and warns when `ci.yml` changed without the shape or when a count or set number went down.
- Refuses an unknown field, a value that is not a plain decimal integer such as `0x4` or `4.0`, an unchanged entry, a `+path` that is not a tracked regular file, and a `-path` for a file that still exists. The result must pass `checkPolicyText` and the pin check before anything is written.
- Warns when an earlier entry with fewer pins and the same shape matches the commit, because the added pin then has no effect. It does not refuse, since a revert needs a new newest entry. When the other kind is out of date too, it says so.
- It is not pinned because no workflow runs it and a reviewer reads its output.

MODIFY `.github/scripts/release-evidence-policy.json`: 52 entries, one line each, then entry 53 for this change.

MODIFY `.github/scripts/release-evidence.test.cjs` (shape, format and entry checks, and the digest of the first 52 entries), NEW `tests/ci-workflows/release-evidence-policy-append.test.ts` with its two layout entries, MODIFY `tests/ci-workflows/ci-scope-reduction.test.ts` (every job in `ci.yml` is required evidence or a named exclusion), MODIFY `tests/ci-workflows/ci-windows-test-set.test.ts` (D8). The scan for tests that select Windows matches the start of a condition, including `test.if`, and must find some. New rule cases cover `pwsh`, `taskkill`, `cmd.exe`, `windows-secret-acl` and `AclHarden`.

Merging test files keeps one risk. 95 members qualify only by file name. Merging one into a file with a plain name takes it out of the set, and only the warning in `gates` says so. The later merging work has to read that list.

MODIFY `structure/ops/cross-platform-ci.md`: shape fields, the append command and the Windows set rules.

## Field chain

| Stage | `linuxShards`, `macosShards`, `jobSet` |
| --- | --- |
| Creation | append script |
| Serialization | `serializePolicies` |
| Reading | `ciShapeOf`, `checkPolicyEntries` |
| Consumers | `ciJobs`, `CI_JOBS`, `validateCiJobs`, two tests in `tests/ci-workflows` that read `CI_JOBS` |

## How each new check can be bypassed

| Check | Runs in | Bypass | Remaining risk |
| --- | --- | --- | --- |
| Exact job shape | release workflow | A reviewed policy change on `dev` | Same trust as before this change |
| Canonical text, entry checks, history digest | `gates`, through the node test | One pull request can change the entry and the test | Review of the pull request |
| Append script refusals | the author's machine | Editing the file by hand | Caught by the checks above, except a pin that a new helper should have had |

## Conditional paths and their triggers

| Path | Trigger in the tests | Effect |
| --- | --- | --- |
| Legacy value | entry without the field, run with the legacy jobs | run qualifies |
| Explicit value | run and entry differ in one field, in both directions | no qualifying evidence |
| Invalid value | null, string, fraction, 0, 65, unknown set | lookup stops with the field name |
| Extra shard job | a `test 1/5` next to four of four | no qualifying evidence |
| Hidden entry | earlier pins equal to or a subset of the later ones, other shape | check fails |
| Partly stated shape | entry with `linuxShards` only, or with none after a complete one | check fails |
| Dropped pin | newest entry without a path that still exists | check fails |
| Non-canonical text | indented text, duplicate key | check fails |

## Verification

Each command ran before the change and exited 0. The Bun suite had two failures on this machine, in `ci-batch-failures.test.ts` and `bun-runtime.test.ts`, with the global Bun 1.4.5 in place of the pinned 1.5.0.

- `node .github/scripts/release-evidence.cjs policy-check` reads the policy and all pinned files.
- `node --test .github/scripts/release-evidence.test.cjs`
- `env -u NO_PROXY -u no_proxy bun test tests/ci-workflows/ tests/test-layout.test.ts tests/test-layout-tooling.test.ts`
- `bun run typecheck`, `bun run privacy:scan`, `bun run structure:check` (reads the structure doc). `bun run check:i18n` does not read these files and is a repository gate only.
- Replay of the 147 recorded runs through old and new code. The verdict per run ID must be identical. This proves that approved runs survive. The other 87 stop at the lane check, so the fixtures prove the new rejections.

## Result

- The policy went from 1,704 lines to 55 with 53 entries.
- The replay gave the same verdict for each of the 147 runs, 60 of which qualify.
- Thirteen deliberate defects in the evidence code, the Windows rules and `ci.yml` each failed a test.
- An independent security audit found no P0 or P1. Three smaller findings were fixed. The append script now prints the required shape with warnings, a pin cannot get lost in two steps, and the command line has a test of its own.
- One finding stays open. A change that moves Windows markers out of many test files at once causes warnings in `gates` and no failure. The author of the merging work has to read them.
