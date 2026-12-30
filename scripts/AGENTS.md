# Script and release-tooling instructions

This file applies to `scripts/` and inherits the repository-wide rules in `/AGENTS.md`.

## Safety boundary

- `scripts/release.ts` is the release authority.
- Release, publish, version-bump, deployment, and package-signing behavior is maintainer-controlled.
- Never run `bun run release`, a publish command, or a deployment command unless the task explicitly requires the action and `MAINTAINERS.md` permits it.
- Changes to release, packaging, dependency-installation, credential, or repository-automation scripts require explicit security review.

## Implementation rules

- Cap scripts at 600 SLOC and functions at 200 code lines and 40 cyclomatic branches.
- Default to no comments. Explain necessary constraints in at most 4 lines and preserve [required annotations](../AGENTS.md#comment-discipline).
- Do not add one-line re-export shims outside index files.
- Keep every baseline and ratchet cap downward-only with `Math.min(previousCap, measuredValue)`. Never raise or drop a recorded cap. Only the four advisory snapshots listed in the [root policy](../AGENTS.md#hard-size-and-complexity-caps) may move in either direction.
- Preserve Linux, macOS, and Windows behavior. Do not add shell-specific assumptions to cross-platform scripts.
- Use explicit paths, deterministic inputs, bounded resource use, and actionable failures.
- Use atomic replacement for files whose partial write would corrupt configuration, package metadata, release state, or recovery data.
- Do not log secrets, tokens, request bodies, account identifiers, private paths, or personal data.
- Do not weaken dry-run, exact-commit, CI-success, or explicit-confirmation gates.
- Generated package assets must be produced by the owning preparation command, not edited manually.

## Required validation

- Run focused tests or probes for the changed script.
- Run `bun run typecheck` and follow [root validation](../AGENTS.md#commands) for `bun run lint:root`.
- Run `bun run privacy:scan` when the script handles configuration, credentials, requests, logs, or account data.
- Follow the root validation policy: run the suite by default; if a full run is too costly, run at least focused regression tests and document the reason and remaining coverage. `bun run prepush` is available as an explicit comprehensive check.
- Report any platform-specific validation that was not executed.
