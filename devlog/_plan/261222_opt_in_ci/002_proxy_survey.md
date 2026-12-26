# How other projects do it

Surveyed on 2026-12-22 through Aside, read only, at each project's default branch. Lines marked "checked" were read again from the source file for this document. The others are the survey's findings.

| Project | Every pull request | Windows tests | Retry |
|---|---|---|---|
| BerriAI/litellm | 55 unit shards, lint, smoke, up to 18 min | after merge (checked) | pytest `--reruns`, never for a timeout (checked) |
| Portkey-AI/gateway | formatting | never | none found |
| maximhq/bifrost | dependency review, scans, linters | never, cross-compiled only | failed items twice |
| theagentrouter/agent-router, formerly envoyproxy/ai-gateway | build, tests, five E2E versions, 24 min | never | `/retest` comment |
| QuantumNous/new-api | Go and frontend tests, 9 min | never | none found |
| songquanpeng/one-api, musistudio/claude-code-router | nothing | never | none found |
| router-for-me/CLIProxyAPI | build only, 3 min | never | not applicable |
| katanemo/plano | unit tests, image build, E2E, 8 min | never | `retries = 2` |
| openai/codex | Bazel on three systems, about 30 min | four cross-compiled shards, native Windows after merge | nextest `retries = 1` (checked) |
| oven-sh/bun | about 190 Buildkite jobs | yes, on reduced lanes | up to three retries per file |

Helicone/ai-gateway keeps no recent runs and is left out.

## What this unit takes from them

- **A label for the heavy suite.** litellm starts its integration suite on the label `run-ci` (checked). Portkey runs its suite on a comment, which was used once in 307 runs. A request nobody makes protects nothing, so the default lane keeps real tests.
- **Retry a failure once, never a timeout.** litellm passes `--rerun-except "from pytest-timeout"`. openai/codex retries once "so one transient failure does not fail full-CI outright". This unit also excludes crashes.
- **Slow Windows checks after merge.** Among the proxies, no project runs Windows tests on every pull request. openai/codex moved its native Windows tests after merge because they approached its 30-minute limit.
- **A required check must always report.** litellm detects changed files inside a job, because a workflow that never starts never reports. The `changes` and `ci` jobs here already work this way, and drafts are not skipped for the same reason.

## Sources

- litellm at `54648499`: `.github/workflows/test-unit.yml` line 1245, `test-integration.yml` line 44, `test-merge-smoke.yml` line 186
- Portkey gateway at `669825cb`: `.github/workflows/run_tests.yml` line 9
- openai/codex: `codex-rs/.config/nextest.toml`, and at `432bb833` `.github/workflows/bazel.yml` lines 150 and 271
- goat-si/goat branch `goat2` at `49053c179`: `.github/workflows/ci.yml`, policy comment and `changes` job
