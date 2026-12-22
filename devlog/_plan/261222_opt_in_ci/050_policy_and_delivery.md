# wp5: policy text, review and delivery

1. Update `AGENTS.md` ("CI policy"), `MAINTAINERS.md` ("Batched merges"), `structure/ops/cross-platform-ci.md` and the English and Spanish contributing pages. They state what the default lane runs, what it defers, the three labels, the retry rule and the two Windows lanes. The rule against a `dev` push trigger and against unrequested macOS or Windows runs on pull requests stays.
2. Run typecheck, structure, privacy, file size, layout and the whole `tests/ci-workflows` directory.
3. Independent review of the diff, with the retry rule, the label path and the evidence policy as its focus. GitHub Actions changes need an explicit security review under `MAINTAINERS.md`.
4. After the release is published, rebase, push, open the pull request and create the labels. The pull request changes `ci.yml`, so it runs the full Linux lane itself.
5. Merge, then dispatch `ci.yml` with `lane=all` and `windows-full.yml` once on `dev`.
6. Measure the first 20 default pull requests with the method from 001 and record the result here. Count how many runs a label restarted. If the target is missed, record the cause and open a follow-up.
