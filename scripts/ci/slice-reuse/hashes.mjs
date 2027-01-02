import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { SCHEMA_VERSION } from "./witness.mjs";

/**
 * Repo-wide test files that walk or read arbitrary files under `tests/`.
 * On Linux (`TEST_FILE_SCOPE=general`) these run inside `static` so the 4 Linux shards
 * stay mutually independent for test-file edits. On macOS (`all`) and Windows (`windows`)
 * any shard containing one of these files defensively hashes all `tests/**` blobs.
 */
export const REPO_WIDE_TESTS_SCANNERS = Object.freeze([
  "tests/test-layout.test.ts",
  "tests/ci-workflows/file-size-ratchet.test.ts",
  "tests/ci-workflows/fixture-dir-uniqueness.test.ts",
  "tests/ci-workflows/ci-windows-test-set.test.ts",
  "tests/ci-workflows/ci-affected-tests.test.ts",
  "tests/ci-workflows/cold-spawn-warmup.test.ts",
  "tests/ci-workflows/test-home-guard.test.ts",
  "tests/ci-workflows/repo-hygiene.test.ts",
  "tests/ci-workflows/structure-ssot.test.ts",
]);

const REPO_WIDE_SCANNER_SET = new Set(REPO_WIDE_TESTS_SCANNERS);

const DEDICATED_LINUX_TEST_RE = /\/(?:api-storage-policy[^/]*|api-storage|api-usage)\.test\.ts$/;
const TEST_FILE_RE = /(?:(?:\.|_)(?:test|spec)\.(?:js|jsx|ts|tsx))$/;

export function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isTestFileForScope(path, scope) {
  if (!path.startsWith("tests/")) return false;
  if (!TEST_FILE_RE.test(path)) return false;
  if (scope === "general") {
    if (DEDICATED_LINUX_TEST_RE.test(path)) return false;
    if (REPO_WIDE_SCANNER_SET.has(path)) return false;
  }
  return true;
}

export function parseDurationsTable(tsvText) {
  const weights = new Map();
  const values = [];
  if (typeof tsvText === "string" && tsvText.length > 0) {
    for (const rawLine of tsvText.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (!line || line.startsWith("#")) continue;
      const parts = line.split("\t");
      if (parts.length !== 2 || !/^[0-9]+$/.test(parts[0])) continue;
      const ms = Number(parts[0]);
      values.push(ms);
      weights.set(parts[1], ms > 0 ? ms : 1);
    }
  }
  values.sort((a, b) => a - b);
  const rawMedian = values.length > 0 ? values[Math.floor((values.length + 1) / 2) - 1] : 1000;
  const fallbackMs = rawMedian > 0 ? rawMedian : 1;
  return { weights, fallbackMs };
}

/**
 * Greedy duration-weighted shard assignment, byte-for-byte identical to
 * `scripts/ci/run-bun-test-batches.sh` (heaviest first, ASCII tie-break, lowest-index least-loaded).
 */
export function computeDurationShards(files, durationsTsvText, shardCount) {
  const { weights, fallbackMs } = parseDurationsTable(durationsTsvText);
  const weighted = files.map(path => ({
    path,
    weight: weights.get(path) ?? fallbackMs,
  }));
  weighted.sort((a, b) => (b.weight - a.weight) || compareAscii(a.path, b.path));

  const loads = new Array(shardCount).fill(0);
  const shards = new Map();
  for (let s = 1; s <= shardCount; s += 1) shards.set(s, []);

  for (const item of weighted) {
    let best = 0;
    for (let i = 1; i < shardCount; i += 1) {
      if (loads[i] < loads[best]) best = i;
    }
    loads[best] += item.weight;
    shards.get(best + 1).push(item.path);
  }
  for (const list of shards.values()) list.sort(compareAscii);
  return shards;
}

function runGit(rootDir, args) {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) {
    delete env[key];
  }
  return execFileSync("git", args, {
    cwd: rootDir,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function readGitTree(rootDir, ref = "HEAD") {
  const raw = runGit(rootDir, ["ls-tree", "-r", "-z", ref]);
  const entries = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const path = record.slice(tabIdx + 1);
    if (meta.length >= 3) {
      entries.push({ mode: meta[0], type: meta[1], sha: meta[2], path });
    }
  }
  entries.sort((a, b) => compareAscii(a.path, b.path));
  return entries;
}

export function safeGitRevParse(rootDir, rev) {
  try {
    return runGit(rootDir, ["rev-parse", "--verify", "--quiet", rev]).trim();
  } catch {
    return "";
  }
}

export function safeGitDiffNames(rootDir, baseRef, headRef = "HEAD") {
  try {
    return runGit(rootDir, ["diff", "--name-only", "--no-renames", "-z", baseRef, headRef, "--"])
      .split("\0")
      .filter(Boolean)
      .sort(compareAscii);
  } catch {
    return null;
  }
}

function hashSlice(workflow, sliceId, params, entries) {
  const h = createHash("sha256");
  h.update(`ocx-slice-reuse:v${SCHEMA_VERSION}\0${workflow}\0${sliceId}\0`);
  const sortedKeys = Object.keys(params).sort(compareAscii);
  for (const key of sortedKeys) {
    h.update(`param:${key}=${String(params[key])}\0`);
  }
  const seen = new Set();
  for (const entry of entries) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    h.update(`${entry.mode} ${entry.sha} ${entry.path}\0`);
  }
  return `sha256:${h.digest("hex")}`;
}

function matchesAnyPrefixOrExact(path, exactSet, prefixes, regexes = []) {
  if (exactSet.has(path)) return true;
  for (const prefix of prefixes) {
    if (path.startsWith(prefix)) return true;
  }
  for (const re of regexes) {
    if (re.test(path)) return true;
  }
  return false;
}

const CI_GLOBAL_EXACT = new Set([
  ".github/workflows/ci.yml",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "scripts/test.ts",
  "scripts/lib/test-runner-bun.ts",
  "scripts/git-repository-env.ts",
]);
const CI_GLOBAL_PREFIXES = [
  ".github/actions/setup-project-bun/",
  "scripts/ci/",
];
const CI_GLOBAL_REGEXES = [
  /^scripts\/test-[^/]+\.ts$/,
];

/**
 * Root-level Cargo/Rustup/Clippy/Rustfmt inputs that Cargo discovers when walking upward
 * from any crate (`native/*`, `desktop/src-tauri`). A root `Cargo.toml` or `Cargo.lock`
 * (or `.cargo/`, `rustfmt.toml`, `clippy.toml`, `rust-toolchain*`) changes Cargo behavior
 * for every Cargo-invoking slice.
 */
const RUST_ROOT_CONFIG_EXACT = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "clippy.toml",
  ".clippy.toml",
  "rustfmt.toml",
  ".rustfmt.toml",
  "rust-toolchain",
  "rust-toolchain.toml",
]);

function isRustRootConfig(path) {
  return path.startsWith(".cargo/") || RUST_ROOT_CONFIG_EXACT.has(path);
}

const RUST_GLOBAL_EXACT = new Set([
  ".github/workflows/rust-crates.yml",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "scripts/ci/rust-crates.ts",
  "scripts/ci/check-rust-crates.sh",
  "scripts/ci/rust-port-policy.ts",
  "scripts/ci/check-port-lints.ts",
  "scripts/ci/slice-reuse.mjs",
  "scripts/git-repository-env.ts",
  "native/clippy.toml",
]);
const RUST_GLOBAL_PREFIXES = [
  "scripts/ci/slice-reuse/",
  ".github/actions/setup-project-bun/",
];

function isCiGlobalFoundation(path) {
  return matchesAnyPrefixOrExact(path, CI_GLOBAL_EXACT, CI_GLOBAL_PREFIXES, CI_GLOBAL_REGEXES);
}

function isRustGlobalFoundation(path) {
  return isRustRootConfig(path) || matchesAnyPrefixOrExact(path, RUST_GLOBAL_EXACT, RUST_GLOBAL_PREFIXES);
}

function filterEntries(allEntries, predicate) {
  return allEntries.filter(entry => predicate(entry.path));
}

function resolveWindowsTestFiles(rootDir, candidateFiles) {
  try {
    const out = execFileSync("bun", ["scripts/ci/windows-test-set.ts"], {
      cwd: rootDir,
      input: `${candidateFiles.join("\n")}\n`,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const list = out.split(/\r?\n/).filter(Boolean).sort(compareAscii);
    return list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

function extraEntriesForOwnedTests(owned, allEntries, byPath) {
  const extras = [];
  if (
    owned.includes("tests/ci-workflows/parity-pool-netns.test.ts")
    || owned.includes("tests/ci-workflows/netns-parity-e2e.test.ts")
  ) {
    extras.push(...allEntries.filter(entry => entry.path.startsWith("tests/e2e-style/")));
  }
  if (owned.includes("tests/ci-workflows/warmup-registration.test.ts")) {
    const fixture = byPath.get("tests/ci-workflows/warmup-registration-fixture.test.ts");
    if (fixture) extras.push(fixture);
  }
  if (owned.includes("tests/claude-integration/messages-overflow-baseline-contract.test.ts")) {
    const target = byPath.get("tests/claude-integration/claude-uncoded-context-overflow.test.ts");
    if (target) extras.push(target);
  }
  if (owned.includes("tests/usage/usage-ledger-file.test.ts")) {
    extras.push(...allEntries.filter(entry => entry.path.startsWith("tests/usage/")));
  }
  if (owned.includes("tests/ci-workflows/ci-scope-gaps.test.ts")) {
    for (const targetPath of [
      "tests/lib/ocx-core-shared-vectors.test.ts",
      "tests/lib/ocx-js-semantics.test.ts",
    ]) {
      const target = byPath.get(targetPath);
      if (target) extras.push(target);
    }
  }
  if (owned.includes("tests/ci-workflows/rust-crates-workflow.test.ts")) {
    const target = byPath.get("tests/ci-workflows/package-native-sources.test.ts");
    if (target) extras.push(target);
  }
  return extras;
}

function addSmokeSlices(addSlice, allEntries, desktopScope) {
  addSlice("docker-smoke", "docker smoke", {}, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path)
    || path === "Dockerfile"
    || path === "compose.yaml"
    || path === ".dockerignore"
    || path === "update-contract.json"
    || path.startsWith("docker/")
    || path.startsWith("src/")
    || path.startsWith("bin/")
    || path.startsWith("data/")
    || path.startsWith("native/")
    || path === "scripts/generate-compatibility-version.ts"
    || path === "scripts/model-metadata.source.json"
    || path === "gui/package.json"
    || path === "gui/bun.lock"
    || path === "gui/index.html"
    || path === "gui/vite.config.ts"
    || /^gui\/tsconfig[^/]*\.json$/.test(path)
    || path.startsWith("gui/src/")
    || path.startsWith("gui/public/"),
  ));

  addSlice("keyring-smoke", "keyring ubuntu", {}, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path)
    || path === "src/lib/keyring-native.ts"
    || path === "src/lib/standalone.ts"
    || path === "scripts/keyring-smoke.ts",
  ));

  addSlice("npm-global-smoke", "npm-global ubuntu-latest", {}, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path)
    || path.startsWith("src/")
    || path.startsWith("bin/")
    || path.startsWith("data/")
    || path.startsWith("skills/ocx/")
    || path.startsWith("gui/")
    || path.startsWith("assets/")
    || path.startsWith("native/")
    || path.startsWith("scripts/")
    || path === "update-contract.json"
    || path === "README.md"
    || path === "SPONSORS.md"
    || path === "AGENTS_INSTALL.md"
    || path === "LICENSE"
    || path === ".npmignore"
    || path === ".gitattributes",
  ));

  addSlice("docs-site-build", "docs site build", {}, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path) || path.startsWith("docs-site/"),
  ));

  addSlice("desktop-shell", "desktop shell", { desktopScope: Boolean(desktopScope) }, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path)
    || isRustRootConfig(path)
    || path.startsWith("desktop/")
    || path.startsWith("app/")
    || path.startsWith("src/")
    || path.startsWith("bin/")
    || path.startsWith("data/")
    || path.startsWith("gui/")
    || path.startsWith("assets/")
    || path.startsWith("scripts/")
    || path.startsWith("native/")
    || path.startsWith("tests/fixtures/")
    || path === "update-contract.json",
  ));

  addSlice("setup-action", "setup action ubuntu-latest", {}, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path) || path.startsWith(".github/actions/"),
  ));

  addSlice("remote-helper", "remote helper ubuntu-latest", {}, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path)
    || isRustRootConfig(path)
    || path === "native/Cargo.toml"
    || path === "native/Cargo.lock"
    || path.startsWith("native/remote-workspace-helper/")
    || path.startsWith("native/ocx-child/")
    || path.startsWith("native/ocx-acp/")
    || path.startsWith("native/ocx-protocol/")
    || path.startsWith("native/goat2/")
    || path === "native/clippy.toml"
    || path.startsWith("tests/fixtures/"),
  ));
}

/**
 * Compute deterministic slice definitions and hashes for `ci.yml`.
 */
export function computeCiSliceHashes(allEntries, options = {}) {
  const {
    rootDir = process.cwd(),
    eventName = "pull_request",
    ciScope = true,
    fastLane = false,
    guiChanged = false,
    desktopScope = false,
    windowsRequested = false,
    macosRequested = false,
    linuxShards = 4,
    windowsShards = 8,
    macosShards = 4,
    durationsTsv = "",
    windowsDurationsTsv = "",
    baseParentSha = "",
    prHeadSha = "",
    changedFiles = null,
    windowsTestFiles = null,
  } = options;

  const byPath = new Map(allEntries.map(entry => [entry.path, entry]));
  const nonTests = allEntries.filter(entry => !entry.path.startsWith("tests/"));
  // Include ALL non-test files under tests/ (preload, helpers, fixtures, snapshots, fake-codex-server, tsconfigs).
  const sharedTestsSupport = allEntries.filter(entry =>
    entry.path.startsWith("tests/") && !TEST_FILE_RE.test(entry.path),
  );

  const slices = {};
  const addSlice = (id, jobName, params, entries) => {
    slices[id] = {
      jobName,
      hash: hashSlice("ci.yml", id, params, entries),
    };
  };

  // 1. static: scans entire repo and diffs HEAD^1 (privacy, structure, typechecks, anti-bloat, roster).
  addSlice("static", "static", {
    eventName,
    ciScope: Boolean(ciScope),
    guiChanged: Boolean(guiChanged),
    baseParentSha: baseParentSha || "none",
  }, allEntries);

  // 2. gates: GUI build, storage-policy, api-usage, release scripts (pins desktop/scripts/*),
  //    app/titlebar/tray GUI tests, and affected or full GUI tests.
  //    When guiChanged is true, gates also uploads commit-specific `dashboard-preview-${{ github.sha }}`,
  //    so bind gates to `prHeadSha` (and exclude gates from reusable candidates in requestedCiSlices).
  const gatesMode = (eventName === "pull_request" && fastLane) ? "affected" : "full";
  const gatesDiffSig = gatesMode === "affected"
    ? (Array.isArray(changedFiles) ? createHash("sha256").update(changedFiles.join("\0")).digest("hex") : `unknown:${Date.now()}`)
    : "full";
  const dashboardPreviewSha = guiChanged ? (prHeadSha || `fresh:${Date.now()}`) : "none";
  addSlice("gates", "gates", {
    gatesMode,
    guiChanged: Boolean(guiChanged),
    dashboardPreviewSha,
    gatesDiffSig,
  }, filterEntries(allEntries, path =>
    isCiGlobalFoundation(path)
    || path.startsWith("src/")
    || path.startsWith("bin/")
    || path.startsWith("data/")
    || path.startsWith("gui/")
    || path.startsWith("desktop/")
    || path.startsWith("app/")
    || path.startsWith("scripts/")
    || path.startsWith(".github/scripts/")
    || path.startsWith(".github/workflows/")
    || (path.startsWith("tests/") && !TEST_FILE_RE.test(path))
    || DEDICATED_LINUX_TEST_RE.test(path),
  ));

  // 3. test-changed: Stage 1 affected tests against HEAD^1 (hashes full tree + full changedFiles list).
  const changedSig = Array.isArray(changedFiles)
    ? createHash("sha256").update(changedFiles.join("\0")).digest("hex")
    : `unknown:${Date.now()}`;
  addSlice("test-changed", "test changed", { changedSig }, allEntries);

  function addTestShards(scope, files, durations, count, id, job) {
    const assignments = computeDurationShards(files, durations, count);
    for (let shard = 1; shard <= count; shard += 1) {
      const owned = assignments.get(shard) ?? [];
      const entries = owned.some(path => REPO_WIDE_SCANNER_SET.has(path))
        ? allEntries
        : [
            ...nonTests,
            ...sharedTestsSupport,
            ...owned.map(path => byPath.get(path)).filter(Boolean),
            ...extraEntriesForOwnedTests(owned, allEntries, byPath),
          ];
      const position = `${shard}/${count}`;
      addSlice(`${id}:${position}`, `${job} ${position}`, {
        scope,
        shard: position,
        ownedCount: owned.length,
        ...(scope === "windows" ? { exactSet: true } : {}),
      }, entries);
    }
  }

  const filesFor = scope => allEntries.map(entry => entry.path).filter(path => isTestFileForScope(path, scope));
  addTestShards("general", filesFor("general"), durationsTsv, linuxShards, "test", "test");
  addSmokeSlices(addSlice, allEntries, desktopScope);

  if (macosRequested) {
    addTestShards("all", filesFor("all"), durationsTsv, macosShards, "platform-macos", "macos");
  }
  if (windowsRequested) {
    const resolved = windowsTestFiles ?? resolveWindowsTestFiles(rootDir, filesFor("windows"));
    if (Array.isArray(resolved) && resolved.length > 0) {
      addTestShards("windows", resolved, windowsDurationsTsv || durationsTsv, windowsShards, "platform-windows", "windows");
    } else {
      // Conservative fallback when bun is unavailable: hash entire repo tree per Windows shard.
      for (let shard = 1; shard <= windowsShards; shard += 1) {
        addSlice(`platform-windows:${shard}/${windowsShards}`, `windows ${shard}/${windowsShards}`, {
          scope: "windows",
          shard: `${shard}/${windowsShards}`,
          exactSet: false,
        }, allEntries);
      }
    }
  }

  return slices;
}

/**
 * Compute deterministic slice definitions and hashes for `rust-crates.yml`.
 */
export function computeRustSliceHashes(allEntries, options = {}) {
  const { crates = "", bun = false, wasm = false } = options;
  const sortedCrates = String(crates).trim().split(/\s+/).filter(Boolean).sort(compareAscii).join(" ");
  const slices = {};
  const addSlice = (id, jobName, params, entries) => {
    slices[id] = {
      jobName,
      hash: hashSlice("rust-crates.yml", id, params, entries),
    };
  };

  const hasContracts = sortedCrates.split(" ").includes("native/ocx-contracts");
  addSlice("rust-check", "rust crates ubuntu-latest", {
    crates: sortedCrates,
    bun: Boolean(bun),
    wasm: Boolean(wasm),
  }, filterEntries(allEntries, path =>
    isRustGlobalFoundation(path)
    || path.startsWith("native/")
    || path.startsWith("tests/fixtures/")
    || (hasContracts && (path.startsWith("schemas/") || path.startsWith("src/generated/contracts/")))
    || (Boolean(bun) && (path.startsWith("src/") || path === "tsconfig.json")),
  ));

  addSlice("rust-package", "packaged rust sources", {}, filterEntries(allEntries, path =>
    isRustGlobalFoundation(path)
    || path.startsWith("native/")
    || path.startsWith("src/")
    || path.startsWith("scripts/")
    || path === "tsconfig.json"
    || path === ".npmignore"
    || path === "tests/preload.ts"
    || path === "tests/ci-workflows/package-native-sources.test.ts"
    || path.startsWith("tests/helpers/")
    || path.startsWith("tests/fixtures/"),
  ));

  addSlice("rust-parity", "native parity", {}, filterEntries(allEntries, path =>
    isRustGlobalFoundation(path)
    || path.startsWith("native/")
    || path.startsWith("src/")
    || path.startsWith("bin/")
    || path.startsWith("data/")
    || path.startsWith("scripts/")
    || path === "tsconfig.json",
  ));

  addSlice("rust-netns-parity", "netns parity", {}, filterEntries(allEntries, path =>
    isRustGlobalFoundation(path)
    || path.startsWith("native/")
    || path.startsWith("src/")
    || path.startsWith("bin/")
    || path.startsWith("data/")
    || path.startsWith("scripts/")
    || path === "tsconfig.json"
    || path.startsWith("tests/e2e-style/")
    || path.startsWith("tests/helpers/")
    || path.startsWith("tests/fixtures/")
    || path === "tests/preload.ts",
  ));

  return slices;
}
