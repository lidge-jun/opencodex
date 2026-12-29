# Eliminate `npm-prepare.mjs` Triple-Unpack Regression

## Problem

PR `#10490` split npm self-update into a prepare phase (`src/update/npm-prepare.mjs`) that runs while the proxy keeps serving, followed by atomic activation (`src/update/npm-activate.mjs`). To enforce registry `sha512` verification before installing, `#10490` ran:

1. `npm pack <pkg>@<version> --pack-destination <stage>/tarball --ignore-scripts --global`
2. Local `sha512` check on `<stage>/tarball/*.tgz`
3. `npm install -g --prefix <stage> --allow-scripts=bun <local.tgz>`

On cold-cache Windows (`windows-latest`, 23.5 MB / 4,008 files), this caused a **~1.9x install regression** (`69.7s -> 131.6s`, first dependency request delayed `+59.1s`).

## Root Cause (Empirically Proven)

Inspecting `pacote` (`lib/file.js`, `lib/fetcher.js`, `lib/remote.js`) and `@npmcli/arborist` (`lib/arborist/build-ideal-tree.js`, `lib/arborist/reify.js`) and tracing `FetcherBase.prototype.extract()` on a 23.0 MB / 4,002-file synthetic tarball on Linux (Node 22 / npm 10.9.9) proved that passing a local `.tgz` to `npm install -g` causes **3 full unpacks** of the 4,000+ file package (plus the `npm pack` subprocess):

1. `Arborist.#add()` sees `!spec.name` for a local file path -> calls `FileFetcher.manifest()` -> **unpacks all files into `_cacache/tmp` and deletes them** (`/* have to unpack the tarball for this */`).
2. `Arborist.#fetchManifest()` rewrites the spec to a relative `file:` path -> calls `FileFetcher.manifest()` a second time -> **unpacks all files into `_cacache/tmp` again and deletes them**.
3. `reify.#extractOrLink()` -> **unpacks all files a third time** into the final stage directory.

Measured on Linux (cold cache, 23.0 MB / 4,002 files, npm 10.9.9):

| Case | Total wall time | Main `.tgz` unpacks | `_cacache/tmp` unpacks |
|---|---:|---:|---:|
| A: direct `npm install -g pkg@ver` | 1,458 ms | 1 | 0 |
| B: `#10490` (`npm pack` + `npm install -g local.tgz`) | 3,778 ms | **3** | **2** |
| **Fix: lockfile-pinned shallow (`--ignore-scripts` + post-verify `rebuild bun`)** | **1,430 ms** (install) | **1** | **0** |

## Chosen Design: Lockfile-Pinned Shallow Staging + Post-Verify `bun` Rebuild + Safe `#10490` Fallback

### Fast Path (registry-only deps, no `peerDependencies`, `bundleDependencies`, or `_hasShrinkwrap`; npm >= 8.18)

1. **`resolveTarget`**: Runs `npm view <pkg>@<req> version dist.integrity dist.tarball dependencies optionalDependencies peerDependencies peerDependenciesMeta bundleDependencies bundledDependencies engines os cpu bin _hasShrinkwrap --json --global --no-workspaces` (20 s default timeout). Unwraps npm 12's single-element JSON array (`[ { ... } ]`) while rejecting empty or multi-element arrays, and requires exact version, string `sha512` `dist.integrity`, and `http(s):` `dist.tarball`.
2. **Fast-path gate**: Checks that the stage is not on a Windows UNC or verbatim `\\` path (where `cmd.exe` rejects UNC `lpCurrentDirectory` and resets `cwd` to `C:\Windows`), that `peerDependencies`, `peerDependenciesMeta`, `bundleDependencies`, `bundledDependencies`, and `_hasShrinkwrap` are absent/empty, every `dependencies`/`optionalDependencies` specifier is a plain registry version/range (no URLs, `file:`, `git+`, or `npm:` aliases), and `engines`/`os`/`cpu`/`bin` are valid. Any install path or manifest outside this shape falls back cleanly to the proven `#10490` `npm pack --pack-destination` + local `sha512` + `npm install -g --prefix <stage> --allow-scripts=bun` path (without relying on `cwd`).
3. **`createStage`**: Creates `<scopeDir>/.ocx-staging-<time>-<rand>`, writes `.ocx-update-owner.json` (`flag: "wx"`), creates `probe-home/`, and (on the fast path) writes synthetic `package.json` (`{ name: "ocx-stage", private: true, dependencies: { [pkgName]: version }, allowScripts: { bun: true } }`) and `package-lock.json` (`lockfileVersion: 3`) pinning exact `version`, `resolved`, `integrity`, and manifest metadata (omitting `hasInstallScript`).
4. **Step 1 — Single-unpack install with zero scripts**: Runs with `cwd = <stage>` and **no `--prefix` CLI flag**:
   ```
   npm install --no-global --location=project
     --install-strategy=shallow --package-lock --no-package-lock-only
     --no-dry-run --no-force --no-workspaces --bin-links
     --ignore-scripts --no-strict-allow-scripts
     [--cache <cachePath>] --no-audit --no-fund
   ```
   - `cwd = <stage>` with `--no-workspaces` makes `loadLocalPrefix()` stop immediately at `<stage>/package.json` (never walking into caller or parent `.npmrc`/`package.json`), while keeping `globalTop` at the system/global prefix (`!== <stage>`). This avoids `npm 8–10`'s Windows `lib/commands/install.js` bug (`if (where === globalTop && !args.length) args = ['.']`) that turned bare `npm install --prefix <stage>` into `npm install .` on Windows where `globalDir` has no `lib/` segment.
   - `Arborist` loads the pinned `package-lock.json` (zero packument/temp-tarball unpacks for the main package).
   - `RemoteFetcher` streams directly into `<stage>/node_modules/<pkgName>` once while `ssri` verifies `sha512 === target.integrity` (`EINTEGRITY` aborts before completion).
   - `--ignore-scripts` guarantees **zero lifecycle scripts execute** while relying on packument metadata and avoids npm 11+/12 `EALLOWSCRIPTS` (which forbids `--allow-scripts` CLI flags on project-scoped installs).
5. **Step 2 — Post-install verification (before any script runs)**:
   - `lockedInstallIntegrityMatches`: `node_modules/.package-lock.json` is a direct regular file inside `<stage>` (no symlinked file or `node_modules/`) with own properties matching exact `version` and `sha512` and none of `link`/`inBundle`/`extraneous`/`dev`/`optional`/`peer`/`devOptional`.
   - `stageHasOnlyTargetPackage`: no sibling packages hoisted under `<stage>/node_modules` (catches pre-8.18 npm ignoring `--install-strategy=shallow`).
   - `reachedDirectly`: `<stagedPackage>` resolves directly under `<stage>`.
   - `manifestDepsMatch`: unpacked `sha512`-verified `package.json` matches pinned `dependencies`, `optionalDependencies`, absent `peerDependencies`/`bundleDependencies`/`npm-shrinkwrap.json`, `os`, `cpu`, and normalized `bin` (matching `npm-normalize-package-bin` and `read-package-json-fast`).
6. **Step 3 — Verified `bun`-only rebuild**:
   - Only when `manifest.dependencies` directly declares `bun` and `bun` declares a lifecycle script (`bunNeedsRebuild`), verifies `stagedBunEntrySafe` (direct regular non-symlink directory, non-aliased HTTP registry lockfile entry, and no other `node_modules/bun` entry anywhere in the lockfile) and runs with `cwd = <stage>`:
     ```
     npm rebuild bun --no-global --location=project
       --no-workspaces --no-force --no-ignore-scripts --no-strict-allow-scripts --bin-links
     ```
   - Uses `<stage>/package.json`'s `allowScripts: { bun: true }` on npm 11+/12, and restricts execution strictly to `bun` on npm 8–10 as well (never executing scripts from the main package or other dependencies).
   - Re-verifies `lockedInstallIntegrityMatches` and `reachedDirectly` afterward, then runs existing `verifyInstallTree`, state compatibility, runtime probes, and `localDrift`.

### Environment Isolation & Timeout Budgets

- `npmPrepareEnvironment(env)` strips case-insensitive `npm_config_allow_scripts` / `npm_config_allow-scripts` (preventing inherited npm 11+/12 `EALLOWSCRIPTS`), `npm_config_workspace`, and `npm_config_workspaces` (preventing `--no-workspaces` / `--global` conflicts) while preserving registry, scoped auth, CA, and HTTP proxy configuration. `bin/ocx.mjs` applies it to npm registry probes, cache resolution, and staged installs.
- Preserves `#10510`'s 360 s Windows `install` safety net (`defaultNpmPrepareTimeouts(platform)`):
  - Fast path on Windows: `resolve (20 s) + install (360 s) + rebuild (120 s) = 500 s` (`< 900 s` orchestrated bound).
  - Fallback path on Windows: `resolve (20 s) + fetch (180 s) + install (360 s) = 560 s` (`< 900 s` orchestrated bound).

## Empirical Compatibility Matrix

Verified end-to-end against real `npm 10.9.9`, `npm 11.21.3`, and `npm 12.2.3` under hostile user `.npmrc` (`allow-scripts=other-dep`, `strict-allow-scripts=true`, `ignore-scripts=true`, `workspaces=true`):
- Fast path: Step 1 executes 0 scripts and sets executable `bin` modes (`0755`); Step 2 executes ONLY `bun`'s `postinstall` (blocking main package and other dependency scripts); tarball fetched/unpacked once.
- Fallback path: `npm pack` + `sha512` check + `npm install -g --allow-scripts=bun` executes `bun`'s `postinstall` and nests `peerDependencies` inside the staged package on npm 10, 11, and 12.
- Floor: npm >= 8.18 is required for `--install-strategy=shallow`; older npm hoisting dependencies outside `<stagedPackage>` fails closed with an explicit diagnostic (`tree-invalid`).
