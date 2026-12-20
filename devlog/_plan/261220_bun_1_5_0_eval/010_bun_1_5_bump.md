# 010 Bun 1.4.4 to 1.5.0

## Pins that move together

- `package.json`: `dependencies.bun`, `testRunnerBun`, `devDependencies["@types/bun"]`, then `bun.lock` via `bun install`.
- `Dockerfile`: `BUN_IMAGE` tag and multi-platform index digest
  (`oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8`, read from the Docker Hub tag API on 2026-12-20), header comment.
- `.github/workflows/deploy-docs.yml`: `package-manager: bun@...`.
- `.github/actions/setup-project-bun/action.yml` and `.github/workflows/ci.yml` comments. Both read the version from package.json.
- Pin assertions in tests: `tests/ci-workflows/install-scripts.test.ts:99-100`.
- `tests/helpers/windows-cli-apply-retention-session.ts:30-31` admits only the official Windows x64 runtime by
  exact version and the SHA-256 of `bun.exe`. Move both together, taking the hash from the official
  `bun-v1.5.0/bun-windows-x64.zip` after checking it against that release's `SHASUMS256.txt`.
- Current-version statements:
  - `CONTRIBUTING.md:76-77`
  - `structure/runtime.md:7`
  - `structure/ops/docs-and-release.md:347,354`
  - `docs-site/src/content/docs/contributing.md:57-58` and its `es` translation
  - `guides/remote-hub.md:677` and its `es` translation (Docker image)
  - `getting-started/installation.md:55` and its `es`/`ko` translations (launcher fallback floor)
  - `reference/architecture.md` (en, es, fr, ko)
  - `troubleshooting/windows-memory.md` (en, es)
  - the providers glob note (en, es, ko)
- Statements that describe a past investigation or a version range keep their version. Examples are the
  1.4.2/1.4.3 history in comments and `structure/runtime.md:8`, and "stable 1.4.0 or newer" capability floors.

## Evidence to collect

1. Surface audit (Terra research task, first pass in scratch `.tmp/audit/report.md`): bun:sqlite call sites,
   `--compile` sidecar and universal binary, node:fs reads of bundled assets, Windows `process.exit` after
   unawaited writes, `fs.watch`, AsyncLocalStorage, timer ordering, production defaults, and every
   pin-rationale comment (#6684 Windows fetch streaming, NSS roots, TLS ClientHello #9197, isolate preload
   #4821, spawnSync oven-sh/bun#44581). The NSS root set was compared directly: 118 roots, identical
   fingerprints on 1.4.4 and 1.5.0.
2. oven-sh/bun#51233: LC_UUID of Bun, of compiled ocx and of Claude Code on both versions, local-network
   use by the sidecar, and a mitigation (deterministic per-slice LC_UUID rewrite before lipo and codesign) or a hold.
3. Compiled asset reads: `src/routing/compatibility/version.ts` and every other import-relative fs read
   reachable in the sidecar, checked with the compiled binary run away from the checkout.
4. Mac A/B (Terra test task): usage-ledger scan throughput, idle CPU and memory of a started proxy,
   request latency. Sample sizes recorded.
5. Windows light smoke on DESKTOP-C795OH4 (Terra task on that host): compiled binary start and
   `--version`, piped stdout across `process.exit`, keyring native addon load, a few focused test files.

## Verification on the bump head

- `bun run typecheck`.
- Runner selection: `scripts/test.ts` resolves a 1.5.0 executable once `testRunnerBun` is 1.5.0. Record
  which binary it chose.
- Earlier runner failure modes:
  - `tests/ci-workflows/test-runner-spawnsync-finalizer.test.ts` (spawnSync, oven-sh/bun#44581)
  - a multi-file `--isolate` run through `bun run test` (the #4821 preload crash)
- Focused SQLite, packaging and install-script tests, then `bun run test:changed`.
- Full `bun run test` on macOS, if feasible.
- PR CI on the exact head. A manual `ci.yml` `lane=all` run is not dispatched by this lane. The pin comments
  require a full cross-platform run on the exact candidate commit, which becomes the coordinator's
  batch run on `dev` after merge.

## Delivery

Draft PR against `dev` filled from the template with the evidence above, a NOT RUN list, and a go/no-go.
Not merged by this lane.
