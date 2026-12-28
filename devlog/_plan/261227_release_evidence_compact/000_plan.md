# Compact and versioned release evidence policy

The release evidence policy has 1,704 lines and grows by 38 lines per approved CI change. The repository rejects files of 2,000 lines, so eight more changes would block every CI pull request. The policy also records only the Windows shard count, so a pull request cannot change the Linux or macOS shard count or add a required job without breaking older evidence. This unit writes one line per entry, records the whole job shape per entry, and removes a file-count floor that would reject the planned merging of test files. Nothing changes for a release that works today.

## Loop spec

| Field | Content |
| --- | --- |
| Archetype | Satisfy a specification, one cycle |
| Trigger | Later work lowers shard counts, adds a `static` job and merges test files |
| Goal | Old evidence qualifies exactly as before, and new entries can state another shape |
| Non-goals | Shard counts in `ci.yml`, the `static` job, `scripts/ci/windows-test-set.ts`, merging the pull request |
| Verifier | Commands in [010](010_phase1.md#verification) and a replay of 147 recorded runs |
| Stop condition | Pull request open against `dev`, checks and security audit clean |
| Memory artifact | This directory |
| Terminal outcomes | Done, blocked (push or audit unavailable), needs a human (policy decision) |
| Escalation | A finding that would change what qualifies as evidence |
| Bounds | None stated, host limits apply. Writes stay in this checkout, its branch and its pull request |

## Work phases

| Phase | Document | Depends on |
| --- | --- | --- |
| wp1 | [010_phase1.md](010_phase1.md) | none |

## Decisions

An architect review (agent `Euclid`, read-only) proposed changes to the first design. Facts behind them are in [001](001_research.md).

| ID | Decision | Review |
| --- | --- | --- |
| D1 | `jobSet` is an integer key into frozen lists in `release-evidence.cjs`. Set 1 is today's list, set 2 adds `static`. Policy data alone cannot drop a job. | accepted |
| D2 | Absent fields mean 5 Linux, 4 macOS and 11 Windows shards and set 1. Any other invalid value stops the lookup. All entries are validated, also before a release lookup. Service entries may not carry the fields. After the first entry that states the whole shape, every later `ci` entry must state it. | amended, adopted |
| D3 | A run with a shard job outside the required names does not qualify. | amended, adopted |
| D4 | `policy-check` compares the file text with its canonical form in a function of its own. | amended, adopted |
| D5 | A separate script appends entries. It refuses a shape that an earlier entry would hide. | amended, adopted |
| D6 | A test pins a digest of the 52 existing entries. | accepted |
| D7 | The new entry states all four fields and is written last. | accepted |
| D8 | Rules replace the count floor: the folder list is written out in the test, every listed folder except `tray` has tests in the set, and every test that selects Windows is in the set. | replaced as proposed |

## Acceptance criteria

1. The policy has one line per entry and the 52 existing entries are unchanged and in order.
2. Absent fields mean the legacy shape. Explicit values are exact. Invalid, forged and incomplete runs do not qualify.
3. The count floor is gone and the tests that found real Windows failures are still required members.
4. The verification commands pass, and an independent security audit has no open P0 or P1 finding.
5. A pull request against `dev` is open and reported.
