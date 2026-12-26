# Bun 1.5.0 evaluation and Rust PR triage (L2 release lane, 2026-12-20)

Roadmap for one lane of the 2026-12-20 release round. Two units.

| Doc | Unit | Outcome |
| --- | --- | --- |
| [010](010_bun_1_5_bump.md) | Bun 1.4.4 to 1.5.0 | Draft pull request moving every Bun pin, with audit, measurements, Windows smoke and a go/no-go recommendation. The coordinator decides the merge. |
| [020](020_rust_pr_triage.md) | Rust native PRs #9875 #9877 #9879 #9882 #9883 #9885 | Priority verdict per PR. P1 items are reviewed and landed, and P2 items are deferred unless already green, current and trivially correct. |

Order: 010 and 020 are independent. 010 has release priority.

Constraints that shape both units:

- `ci.yml` `lane=all` is never dispatched from this lane. The pin comments in the Dockerfile,
  `setup-project-bun` and `ci.yml` ask for a full cross-platform run on the exact candidate head
  before promotion. That run is the coordinator's batch decision after merge.
- The Windows host DESKTOP-C795OH4 takes light work only (compiled binary smoke and a few test files).
- The Bun 1.4.4 binary used for A/B measurement lives in `~/.cache/opencodex/scratch/bun-1.5-eval/`,
  outside the shared toolchain.
