# Facts measured on dev at 71f6c9a81

- The policy has 1,704 lines and 52 entries, 49 `ci` and 3 `service`. Its text equals `JSON.stringify(value, null, 2)` plus a newline, so it has no duplicate keys and parsing loses nothing.
- No script writes the policy. Entries were appended by hand.
- Of the `ci` entries, 10 have no `windowsShards` field and mean 11 shards, 30 state 14 and 9 state 8. The workflow file is still in the local object store for all but the first two `ci` entries, and each of those uses `test N/5` and `macos N/4`.
- GitHub lists 147 successful manual `ci.yml` runs on `dev`. With the current policy 60 qualify and 87 do not. All 60 have exactly 5 Linux, 4 macOS and 11, 14 or 8 Windows shard jobs. A rule against extra shard names therefore changes no verdict.
- `assertPolicy` returns the first entry whose pinned files all match. An earlier entry with the same pins, or with a subset of them, hides a later one, and the earlier shape would be used. No current entry is hidden.
- `tests/tray` does not exist. Every other folder in `WINDOWS_DIRECTORIES` has tests.
- 1,255 of about 3,840 test files are in the Windows set. 54 files have a condition that starts by selecting Windows, and all 54 are in it.
- `ci-scope-reduction.test.ts` lists the required jobs by hand. A new job in `ci.yml` that nobody adds to that list goes unnoticed.

## Lanes

| Question | Lane | Answer |
| --- | --- | --- |
| Does the proposed design hold against the code? | explorer 01a2b6ed-dfd3-7a61-970b-f6d2c8740a67 | Yes, after changes to D2 to D5 and a replacement for D8 |
| Can a forged or incomplete run qualify, or an approved one stop qualifying? | explorer 01a2b6f4-be5a-7fd0-a260-325dc206227a | No for both. Three P2 gaps in the plan were closed |

## Sources

- `.github/scripts/release-evidence.cjs:112` (`assertPolicy`, first match), opened 2026-12-27
- `tests/ci-workflows/ci-scope-reduction.test.ts:495` (hand-written job list), opened 2026-12-27
- `scripts/ci/windows-test-set.ts:17` (folders and markers), opened 2026-12-27
- https://github.com/lidge-jun/opencodex/actions/workflows/ci.yml (147 manual runs on `dev`), opened 2026-12-27

## Alternatives

- A list of job names in each entry. Rejected because policy data alone could then drop a job.
- A percentage floor for the Windows set. Rejected because merging files changes the numerator and the denominator by unknown amounts.
- Deleting old entries to save lines. Rejected because published revisions are verified against them.

## Decisions changed

- The append script moved out of `release-evidence.cjs`, so release jobs do not load code that writes files.
- The check for hidden entries compares subsets of pins, not only equal pins.
- The Windows folder list is written out in the test, because a loop over the exported list cannot notice a removed folder.
