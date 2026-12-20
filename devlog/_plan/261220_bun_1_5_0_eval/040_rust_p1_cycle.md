# 040 Rust P1 cycle: #9882 and #9885

## #9882

The Terra security review at head `cc7ba4450` requested changes. The finding concerns request-target admission on the
Child data listener and is kept in scratch space until the fix is public.

Plan:

1. A Terra implementer adds one commit to the PR branch (`luvs01:fix/child-listener-scope`, maintainer edits allowed)
   in `native/ocx-child/src/routes.rs` and, if needed, `relay.rs`. It rejects request targets that path
   normalization could turn into a different route before any data-route admission, and adds regression tests that
   prove no upstream contact. The test bodies follow the public diff.
2. `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked` in
   `native/ocx-child`, plus the three Bun link tests named in the PR body.
3. Round 2 of the same Terra security reviewer (`continueFrom`) on the new head.
4. An explicit security review recorded on the PR as an owner review, per `MAINTAINERS.md`.
5. Squash-merge once the PR's `remote helper ubuntu-latest` job and gates are green on the exact head and the
   branch is current with `dev`.

## #9885

A Terra review is in progress at `f2b5060b3`. If it approves and exact-head CI is green, update the branch if needed
and squash-merge. Otherwise record the findings on the PR and defer.

## Out of scope

#9875, #9877, #9879 and #9883 stay P2 and are deferred. #9875 lands only if it is green, current and trivially
correct, which this cycle checks once.
