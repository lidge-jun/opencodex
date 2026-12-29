#!/usr/bin/env node
/**
 * PR-Scoped Incremental Slice Reuse engine for OpenCodex CI (`ci.yml` and `rust-crates.yml`).
 *
 * Zero-dependency Node ESM script runnable in the lightweight `changes` and aggregate `ci` /
 * `rust-crates` jobs without installing Bun or repository dependencies.
 *
 * Security & Correctness Model:
 *  - Eligibility: STRICTLY `pull_request` events on same-repository branches
 *    (`head.repo.id === base.repo.id && head.repo.full_name === GITHUB_REPOSITORY`),
 *    explicitly excluding external forks, Dependabot/Renovate bots, and `ci:no-reuse`.
 *  - Hardcoded OFF on `push`, `workflow_dispatch`, `schedule`, `windows-full.yml`,
 *    `service-lifecycle.yml`, and `release.yml`. Stage 3 release evidence is 100% fresh.
 *  - Direct-Witness Verification (Zero Transitive Trust): a slice is reused ONLY when a
 *    prior `pull_request` run for the SAME repository, PR number, head branch, and workflow
 *    directly executed BOTH the planning job and the target job to `status === "completed"`
 *    and `conclusion === "success"`, AND its run-scoped immutable manifest artifact binds
 *    the exact SHA-256 slice hash, repo ID, PR number, run ID, attempt, and PR head SHA.
 *  - Asymmetry: `plan` FAILS OPEN on any API/network/parse error (runs everything freshly);
 *    `verify` FAILS CLOSED in the aggregate job on any missing/unverified/forged witness.
 *
 * Usage:
 *   node scripts/ci/slice-reuse.mjs plan --workflow <ci.yml|rust-crates.yml> --manifest-out <file>
 *   node scripts/ci/slice-reuse.mjs verify --workflow <ci.yml|rust-crates.yml>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

export const SCHEMA_VERSION = 1;
export const MAX_CANDIDATE_RUNS = 10;
export const MAX_ZIP_BYTES = 512 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const DEFAULT_API_TIMEOUT_MS = 12_000;
export const DEFAULT_LOOKUP_BUDGET_MS = 90_000;

export const SUPPORTED_WORKFLOWS = Object.freeze(["ci.yml", "rust-crates.yml"]);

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

const DISALLOWED_LOGINS = new Set([
  "dependabot[bot]",
  "dependabot-preview[bot]",
  "renovate[bot]",
  "github-actions[bot]",
]);

export function isDisallowedUser(login) {
  if (typeof login !== "string") return false;
  const lower = login.trim().toLowerCase();
  if (!lower) return false;
  if (DISALLOWED_LOGINS.has(lower)) return true;
  return lower.startsWith("dependabot") || lower.startsWith("renovate");
}

export function artifactPrefixFor(workflow) {
  if (workflow === "ci.yml") return "ci-slice-manifest-v1";
  if (workflow === "rust-crates.yml") return "rust-crates-slice-manifest-v1";
  throw new Error(`Unsupported workflow for slice reuse: ${workflow}`);
}

export function plannerJobNameFor(workflow) {
  if (workflow === "ci.yml") return "changes";
  if (workflow === "rust-crates.yml") return "select rust crates";
  throw new Error(`Unsupported workflow for slice reuse: ${workflow}`);
}

export function extractPrNumber(run) {
  const title = typeof run?.display_title === "string" ? run.display_title : (typeof run?.name === "string" ? run.name : "");
  const match = /\bpr=(\d+)$/.exec(title.trim());
  if (match) return Number(match[1]);
  if (Array.isArray(run?.pull_requests) && run.pull_requests.length === 1 && Number.isInteger(run.pull_requests[0]?.number)) {
    return run.pull_requests[0].number;
  }
  return null;
}

/**
 * Pure eligibility gate. Must agree between `plan` and `verify`.
 */
export function evaluateEligibility(ctx) {
  if (ctx.eventName !== "pull_request") {
    return { eligible: false, reason: `event '${ctx.eventName || "unset"}' never uses slice reuse` };
  }
  if (!SUPPORTED_WORKFLOWS.includes(ctx.workflow)) {
    return { eligible: false, reason: `workflow '${ctx.workflow || "unset"}' does not support slice reuse` };
  }
  if (ctx.noReuseLabel === true || ctx.noReuseLabel === "true") {
    return { eligible: false, reason: "ci:no-reuse label forces fresh execution" };
  }
  if (isDisallowedUser(ctx.actor) || isDisallowedUser(ctx.prAuthor)) {
    return { eligible: false, reason: `automated actor/author (${ctx.prAuthor || ctx.actor}) excluded from slice reuse` };
  }
  if (!ctx.repository || !/^[^/\s]+\/[^/\s]+$/.test(ctx.repository)) {
    return { eligible: false, reason: "missing or invalid GITHUB_REPOSITORY" };
  }
  const prNum = Number(ctx.prNumber);
  if (!Number.isInteger(prNum) || prNum <= 0) {
    return { eligible: false, reason: "missing or invalid PR_NUMBER" };
  }
  if (!ctx.headRef) {
    return { eligible: false, reason: "missing PR_HEAD_REF" };
  }
  if (!ctx.headRepoId || !ctx.baseRepoId || String(ctx.headRepoId) !== String(ctx.baseRepoId)) {
    return { eligible: false, reason: "fork PRs (head repo id != base repo id) never reuse slices" };
  }
  if (!ctx.headRepoFullName || ctx.headRepoFullName.toLowerCase() !== ctx.repository.toLowerCase()) {
    return { eligible: false, reason: "fork PRs (head repo != base repo) never reuse slices" };
  }
  if (!ctx.prHeadSha || !/^[0-9a-f]{40}$/i.test(ctx.prHeadSha)) {
    return { eligible: false, reason: "missing or invalid PR_HEAD_SHA" };
  }
  if (!ctx.ghToken) {
    return { eligible: false, reason: "missing GH_TOKEN for GitHub Actions API verification" };
  }
  return { eligible: true, reason: "same-repo pull_request eligible for incremental slice reuse" };
}

/* -------------------------------------------------------------------------- */
/* Pure-JS Central-Directory ZIP reader (handles actions/upload-artifact)     */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Extract the single JSON manifest from a GitHub Actions artifact ZIP archive.
 * Reads the Central Directory (not local-header sizes) so streaming bit-3 data-descriptor
 * ZIPs produced by `actions/upload-artifact` parse reliably, while enforcing strict
 * compressed/uncompressed caps and IEEE 802.3 CRC-32 validation.
 */
export function parseZipSingleEntry(buffer, options = {}) {
  const maxZipBytes = options.maxZipBytes ?? MAX_ZIP_BYTES;
  const maxManifestBytes = options.maxManifestBytes ?? MAX_MANIFEST_BYTES;
  if (!Buffer.isBuffer(buffer)) throw new Error("ZIP payload must be a Buffer");
  if (buffer.length < 22) throw new Error("ZIP payload too small");
  if (buffer.length > maxZipBytes) throw new Error(`ZIP payload exceeds ${maxZipBytes} byte cap`);

  // Find End of Central Directory record (0x06054b50), scanning backwards up to max 64 KiB comment.
  const minPos = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = buffer.length - 22; pos >= minPos; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error("ZIP End of Central Directory signature not found");

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  if (entryCount !== 1) throw new Error(`Expected exactly 1 manifest entry in ZIP, found ${entryCount}`);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset || cdOffset + 46 > buffer.length) {
    throw new Error("ZIP Central Directory bounds invalid");
  }
  if (buffer.readUInt32LE(cdOffset) !== 0x02014b50) {
    throw new Error("ZIP Central Directory entry signature mismatch");
  }

  const method = buffer.readUInt16LE(cdOffset + 10);
  const expectedCrc = buffer.readUInt32LE(cdOffset + 16);
  const compSize = buffer.readUInt32LE(cdOffset + 20);
  const uncompSize = buffer.readUInt32LE(cdOffset + 24);
  const nameLen = buffer.readUInt16LE(cdOffset + 28);
  const localHeaderOffset = buffer.readUInt32LE(cdOffset + 42);

  if (uncompSize > maxManifestBytes) {
    throw new Error(`Manifest uncompressed size ${uncompSize} exceeds ${maxManifestBytes} byte cap`);
  }
  if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
    throw new Error("ZIP64 manifests are not permitted");
  }

  const fileNameEnd = cdOffset + 46 + nameLen;
  if (fileNameEnd > eocdOffset || fileNameEnd > buffer.length) {
    throw new Error("ZIP Central Directory filename exceeds Central Directory bounds");
  }
  const fileName = buffer.subarray(cdOffset + 46, fileNameEnd).toString("utf8");
  if (!fileName.endsWith(".json") || fileName.includes("..") || fileName.startsWith("/")) {
    throw new Error(`Unexpected manifest entry filename: ${fileName}`);
  }

  if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
    throw new Error("ZIP Local File Header signature invalid");
  }
  const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
  const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + compSize;
  if (dataEnd > buffer.length) {
    throw new Error("ZIP compressed entry exceeds buffer bounds");
  }

  const compressed = buffer.subarray(dataStart, dataEnd);
  let output;
  if (method === 0) {
    if (compSize !== uncompSize) throw new Error("Stored ZIP entry size mismatch");
    output = compressed;
  } else if (method === 8) {
    output = inflateRawSync(compressed, { maxOutputLength: maxManifestBytes });
  } else {
    throw new Error(`Unsupported ZIP compression method ${method}`);
  }

  if (output.length > maxManifestBytes) {
    throw new Error(`Decompressed manifest exceeds ${maxManifestBytes} byte cap`);
  }
  if (output.length !== uncompSize) {
    throw new Error(`Decompressed size mismatch: expected ${uncompSize}, got ${output.length}`);
  }
  const actualCrc = crc32(output);
  if (actualCrc !== expectedCrc) {
    throw new Error(`ZIP CRC-32 mismatch: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`);
  }

  return { fileName, text: output.toString("utf8") };
}

/* -------------------------------------------------------------------------- */
/* Exact Shard Assignment (mirrors scripts/ci/run-bun-test-batches.sh)        */
/* -------------------------------------------------------------------------- */

function compareAscii(a, b) {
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

/* -------------------------------------------------------------------------- */
/* Deterministic Git Tree Inspection & Slice Hashing                          */
/* -------------------------------------------------------------------------- */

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

function safeGitRevParse(rootDir, rev) {
  try {
    return runGit(rootDir, ["rev-parse", "--verify", "--quiet", rev]).trim();
  } catch {
    return "";
  }
}

function safeGitDiffNames(rootDir, baseRef, headRef = "HEAD") {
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
    baseRosterSha = "",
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

  // 1. static: scans entire repo (privacy:scan, structure:check, typechecks, test-roster, guards).
  addSlice("static", "static", {
    eventName,
    ciScope: Boolean(ciScope),
    guiChanged: Boolean(guiChanged),
    baseRosterSha: baseRosterSha || "none",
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

  // 4. Linux full shards (test 1/N .. N/N, TEST_FILE_SCOPE=general).
  const generalFiles = allEntries
    .map(entry => entry.path)
    .filter(path => isTestFileForScope(path, "general"));
  const linuxAssignments = computeDurationShards(generalFiles, durationsTsv, linuxShards);
  for (let shard = 1; shard <= linuxShards; shard += 1) {
    const owned = linuxAssignments.get(shard) ?? [];
    const hasRepoWideScanner = owned.some(path => REPO_WIDE_SCANNER_SET.has(path));
    const entries = hasRepoWideScanner
      ? allEntries
      : [
          ...nonTests,
          ...sharedTestsSupport,
          ...owned.map(path => byPath.get(path)).filter(Boolean),
          ...extraEntriesForOwnedTests(owned, allEntries, byPath),
        ];
    addSlice(`test:${shard}/${linuxShards}`, `test ${shard}/${linuxShards}`, {
      scope: "general",
      shard: `${shard}/${linuxShards}`,
      ownedCount: owned.length,
    }, entries);
  }

  // 5. Area smokes & narrow jobs.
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
    || path.startsWith("native/remote-workspace-helper/")
    || path.startsWith("native/ocx-child/")
    || path.startsWith("native/ocx-acp/")
    || path.startsWith("native/ocx-protocol/")
    || path.startsWith("native/goat2/")
    || path === "native/clippy.toml"
    || path.startsWith("tests/fixtures/"),
  ));

  // 6. Optional macOS shards (ci:macos).
  if (macosRequested) {
    const allScopeFiles = allEntries
      .map(entry => entry.path)
      .filter(path => isTestFileForScope(path, "all"));
    const macosAssignments = computeDurationShards(allScopeFiles, durationsTsv, macosShards);
    for (let shard = 1; shard <= macosShards; shard += 1) {
      const owned = macosAssignments.get(shard) ?? [];
      const hasRepoWideScanner = owned.some(path => REPO_WIDE_SCANNER_SET.has(path));
      const entries = hasRepoWideScanner
        ? allEntries
        : [
            ...nonTests,
            ...sharedTestsSupport,
            ...owned.map(path => byPath.get(path)).filter(Boolean),
            ...extraEntriesForOwnedTests(owned, allEntries, byPath),
          ];
      addSlice(`platform-macos:${shard}/${macosShards}`, `macos ${shard}/${macosShards}`, {
        scope: "all",
        shard: `${shard}/${macosShards}`,
        ownedCount: owned.length,
      }, entries);
    }
  }

  // 7. Optional Windows shards (ci:windows or Windows-sensitive ci:train).
  if (windowsRequested) {
    const candidateFiles = allEntries
      .map(entry => entry.path)
      .filter(path => isTestFileForScope(path, "windows"));
    const resolved = windowsTestFiles ?? resolveWindowsTestFiles(rootDir, candidateFiles);
    if (Array.isArray(resolved) && resolved.length > 0) {
      const winAssignments = computeDurationShards(resolved, windowsDurationsTsv || durationsTsv, windowsShards);
      for (let shard = 1; shard <= windowsShards; shard += 1) {
        const owned = winAssignments.get(shard) ?? [];
        const hasRepoWideScanner = owned.some(path => REPO_WIDE_SCANNER_SET.has(path));
        const entries = hasRepoWideScanner
          ? allEntries
          : [
              ...nonTests,
              ...sharedTestsSupport,
              ...owned.map(path => byPath.get(path)).filter(Boolean),
              ...extraEntriesForOwnedTests(owned, allEntries, byPath),
            ];
        addSlice(`platform-windows:${shard}/${windowsShards}`, `windows ${shard}/${windowsShards}`, {
          scope: "windows",
          shard: `${shard}/${windowsShards}`,
          ownedCount: owned.length,
          exactSet: true,
        }, entries);
      }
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

  addSlice("rust-check", "rust crates ubuntu-latest", {
    crates: sortedCrates,
    bun: Boolean(bun),
    wasm: Boolean(wasm),
  }, filterEntries(allEntries, path =>
    isRustGlobalFoundation(path)
    || path.startsWith("native/")
    || path.startsWith("tests/fixtures/")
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

/* -------------------------------------------------------------------------- */
/* Safe GitHub Actions API Client (strips Authorization on Blob redirects)    */
/* -------------------------------------------------------------------------- */

export function createGitHubClient({ token, apiBase = "https://api.github.com", fetchImpl = fetch, timeoutMs = DEFAULT_API_TIMEOUT_MS }) {
  const baseHeaders = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${token}`,
    "User-Agent": "opencodex-slice-reuse/1",
  };

  async function withTimeoutFetch(url, init, consume, opts = {}) {
    const parentSignal = opts?.signal;
    if (parentSignal?.aborted) {
      throw parentSignal.reason instanceof Error
        ? parentSignal.reason
        : new Error("Slice reuse lookup deadline exceeded");
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(parentSignal.reason ?? new Error("Slice reuse lookup deadline exceeded"));
    if (parentSignal) parentSignal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`Request timeout (${timeoutMs}ms)`)), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      return await consume(res, controller.signal);
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  async function getJson(path, opts = {}) {
    const url = path.startsWith("http") ? path : `${apiBase}${path}`;
    return await withTimeoutFetch(url, { headers: baseHeaders, redirect: "manual" }, async res => {
      if (!res.ok) {
        throw new Error(`GitHub API ${res.status} for ${path}`);
      }
      return await res.json();
    }, opts);
  }

  async function listPaginated(path, arrayKey, maxPages = 5, opts = {}) {
    const items = [];
    for (let page = 1; page <= maxPages; page += 1) {
      if (opts?.signal?.aborted) {
        throw opts.signal.reason instanceof Error
          ? opts.signal.reason
          : new Error("Slice reuse lookup deadline exceeded");
      }
      const sep = path.includes("?") ? "&" : "?";
      const data = await getJson(`${path}${sep}per_page=100&page=${page}`, opts);
      const batch = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : [];
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }

  async function readBoundedZipResponse(finalRes, artifactId, signal) {
    if (!finalRes.ok) {
      throw new Error(`Artifact download failed (${finalRes.status}) for artifact ${artifactId}`);
    }
    const contentLength = Number(finalRes.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_ZIP_BYTES) {
      throw new Error(`Artifact ${artifactId} content-length ${contentLength} exceeds ${MAX_ZIP_BYTES} cap`);
    }
    if (finalRes.body && typeof finalRes.body.getReader === "function") {
      const reader = finalRes.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw signal.reason instanceof Error ? signal.reason : new Error("Artifact stream aborted");
          }
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_ZIP_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(`Artifact ${artifactId} stream exceeds ${MAX_ZIP_BYTES} cap`);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    }
    const buf = Buffer.from(await finalRes.arrayBuffer());
    if (buf.length > MAX_ZIP_BYTES) {
      throw new Error(`Artifact ${artifactId} size ${buf.length} exceeds ${MAX_ZIP_BYTES} cap`);
    }
    return buf;
  }

  /**
   * Download an artifact ZIP archive. Uses `redirect: "manual"` and strips the `Authorization`
   * header before following the 302 redirect to Azure Blob Storage so the GitHub token is
   * never leaked cross-origin. Timeout covers both headers and body/stream consumption.
   */
  async function downloadArtifactZip(repo, artifactId, opts = {}) {
    const url = `${apiBase}/repos/${repo}/actions/artifacts/${artifactId}/zip`;
    const firstResult = await withTimeoutFetch(url, { headers: baseHeaders, redirect: "manual" }, async (first, signal) => {
      if (first.status >= 300 && first.status < 400) {
        const location = first.headers.get("location");
        if (!location || !/^https:\/\//i.test(location)) {
          throw new Error(`Unsafe or missing artifact redirect URL for artifact ${artifactId}`);
        }
        return { redirect: location };
      }
      return { buf: await readBoundedZipResponse(first, artifactId, signal) };
    }, opts);
    if (firstResult.buf) return firstResult.buf;
    // Deliberately omit Authorization header on cross-origin Azure Blob redirect.
    return await withTimeoutFetch(
      firstResult.redirect,
      { headers: { "User-Agent": "opencodex-slice-reuse/1" }, redirect: "error" },
      (finalRes, signal) => readBoundedZipResponse(finalRes, artifactId, signal),
      opts,
    );
  }

  return { getJson, listPaginated, downloadArtifactZip };
}

/* -------------------------------------------------------------------------- */
/* Manifest Binding Validation & Direct-Witness Resolution                    */
/* -------------------------------------------------------------------------- */

export function validateManifest(manifest, expected) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("manifest is not a JSON object");
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`unsupported manifest schemaVersion: ${manifest.schemaVersion}`);
  }
  if (manifest.workflow !== expected.workflow) {
    throw new Error(`manifest workflow mismatch: ${manifest.workflow} != ${expected.workflow}`);
  }
  if (String(manifest.repository ?? "").toLowerCase() !== String(expected.repository).toLowerCase()) {
    throw new Error(`manifest repository mismatch: ${manifest.repository}`);
  }
  if (String(manifest.repoId ?? "") !== String(expected.repoId)) {
    throw new Error(`manifest repoId mismatch: ${manifest.repoId}`);
  }
  if (Number(manifest.prNumber) !== Number(expected.prNumber)) {
    throw new Error(`manifest prNumber mismatch: ${manifest.prNumber} != ${expected.prNumber}`);
  }
  if (expected.runId !== undefined && String(manifest.runId ?? "") !== String(expected.runId)) {
    throw new Error(`manifest runId mismatch: ${manifest.runId} != ${expected.runId}`);
  }
  if (expected.runAttempt !== undefined && Number(manifest.runAttempt) !== Number(expected.runAttempt)) {
    throw new Error(`manifest runAttempt mismatch: ${manifest.runAttempt} != ${expected.runAttempt}`);
  }
  if (expected.prHeadSha !== undefined && String(manifest.prHeadSha ?? "").toLowerCase() !== String(expected.prHeadSha).toLowerCase()) {
    throw new Error(`manifest prHeadSha mismatch: ${manifest.prHeadSha} != ${expected.prHeadSha}`);
  }
  if (!manifest.slices || typeof manifest.slices !== "object" || Array.isArray(manifest.slices)) {
    throw new Error("manifest missing slices map");
  }
  return manifest;
}

async function fetchLivePrAndVerifySameRepo(client, ctx) {
  const pr = await client.getJson(`/repos/${ctx.repository}/pulls/${ctx.prNumber}`);
  if (pr?.state !== "open") {
    throw new Error(`PR #${ctx.prNumber} is not open (state=${pr?.state})`);
  }
  const liveHeadId = pr?.head?.repo?.id;
  const liveBaseId = pr?.base?.repo?.id;
  if (liveHeadId == null || liveBaseId == null || String(liveHeadId) !== String(liveBaseId)) {
    throw new Error(`PR #${ctx.prNumber} is from an external fork (head=${liveHeadId}, base=${liveBaseId})`);
  }
  if (String(liveBaseId) !== String(ctx.baseRepoId)) {
    throw new Error(`PR #${ctx.prNumber} base repo id mismatch (${liveBaseId} != ${ctx.baseRepoId})`);
  }
  if (String(pr?.head?.repo?.full_name ?? "").toLowerCase() !== ctx.repository.toLowerCase()) {
    throw new Error(`PR #${ctx.prNumber} head repo full_name mismatch (${pr?.head?.repo?.full_name})`);
  }
  if (isDisallowedUser(pr?.user?.login)) {
    throw new Error(`PR #${ctx.prNumber} author '${pr?.user?.login}' excluded from slice reuse`);
  }
  if (Array.isArray(pr?.labels) && pr.labels.some(label => label?.name === "ci:no-reuse")) {
    throw new Error(`PR #${ctx.prNumber} carries live ci:no-reuse label; slice reuse forbidden`);
  }
  return pr;
}

async function fetchManifestFromRun(client, repository, runId, artifactName, expectedBinding, opts = {}) {
  const artifacts = await client.listPaginated(`/repos/${repository}/actions/runs/${runId}/artifacts`, "artifacts", 2, opts);
  const artifact = artifacts.find(item => item && item.name === artifactName && item.expired !== true);
  if (!artifact) {
    throw new Error(`artifact '${artifactName}' not found or expired on run ${runId}`);
  }
  if (Number(artifact.size_in_bytes ?? 0) > MAX_ZIP_BYTES) {
    throw new Error(`artifact '${artifactName}' size ${artifact.size_in_bytes} exceeds ${MAX_ZIP_BYTES} cap`);
  }
  const zipBuf = await client.downloadArtifactZip(repository, artifact.id, opts);
  const { text } = parseZipSingleEntry(zipBuf);
  const rawSha = createHash("sha256").update(text, "utf8").digest("hex");
  const parsed = JSON.parse(text);
  validateManifest(parsed, expectedBinding);
  return { manifest: parsed, rawSha };
}

/**
 * Find direct-execution green witnesses among recent completed `pull_request` runs for the same PR.
 * Bounded by an overall `budgetMs` deadline so slow GitHub API responses never risk the `changes`
 * job timeout; if the deadline expires, in-flight requests abort and `{}` is returned (fail-open).
 */
export async function findReusedSlices({
  client,
  ctx,
  currentManifest,
  requestedSliceIds,
  budgetMs = DEFAULT_LOOKUP_BUDGET_MS,
}) {
  const reusePlan = {};
  const remaining = new Set(requestedSliceIds);
  if (remaining.size === 0) return reusePlan;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return {};

  const budgetController = new AbortController();
  const budgetTimer = setTimeout(() => {
    budgetController.abort(new Error(`Slice reuse lookup budget (${budgetMs}ms) exceeded`));
  }, budgetMs);
  const reqOpts = { signal: budgetController.signal };

  try {
    const plannerName = plannerJobNameFor(ctx.workflow);
    const prefix = artifactPrefixFor(ctx.workflow);
    const expectedWorkflowPath = `.github/workflows/${ctx.workflow}`;
    const currentRunId = String(ctx.runId ?? "");
    const currentAttempt = Number(ctx.runAttempt ?? 1);

    const encodedBranch = encodeURIComponent(ctx.headRef);
    let runsResp;
    try {
      runsResp = await client.getJson(
        `/repos/${ctx.repository}/actions/workflows/${encodeURIComponent(ctx.workflow)}/runs?event=pull_request&branch=${encodedBranch}&per_page=30`,
        reqOpts,
      );
    } catch (error) {
      if (budgetController.signal.aborted) return {};
      throw error;
    }
    const rawRuns = Array.isArray(runsResp?.workflow_runs) ? runsResp.workflow_runs : [];

    const isEligibleCandidateRun = run => Boolean(
      run
      && run.event === "pull_request"
      && run.head_branch === ctx.headRef
      && String(run.repository?.id ?? "") === String(ctx.baseRepoId)
      && String(run.head_repository?.id ?? "") === String(ctx.baseRepoId)
      && typeof run.path === "string"
      && run.path === expectedWorkflowPath
      && extractPrNumber(run) === Number(ctx.prNumber),
    );

    const candidates = [];
    // Also consider earlier attempts of the current run if this is a full rerun (attempt > 1).
    if (currentRunId && currentAttempt > 1) {
      const selfRun = rawRuns.find(r => String(r.id) === currentRunId && isEligibleCandidateRun(r));
      if (selfRun) {
        for (let attempt = currentAttempt - 1; attempt >= 1; attempt -= 1) {
          candidates.push({ run: selfRun, mode: "attempt", attempt });
        }
      }
    }

    const priorRuns = rawRuns
      .filter(run => run && String(run.id) !== currentRunId && isEligibleCandidateRun(run))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, MAX_CANDIDATE_RUNS);

    for (const run of priorRuns) {
      candidates.push({ run, mode: "latest", attempt: Number(run.run_attempt ?? 1) });
    }

    for (const candidate of candidates) {
      if (remaining.size === 0) break;
      if (budgetController.signal.aborted) return {};
      const { run, mode } = candidate;
      let jobs;
      try {
        const jobsUrl = mode === "attempt"
          ? `/repos/${ctx.repository}/actions/runs/${run.id}/attempts/${candidate.attempt}/jobs`
          : `/repos/${ctx.repository}/actions/runs/${run.id}/jobs?filter=latest`;
        jobs = await client.listPaginated(jobsUrl, "jobs", 3, reqOpts);
      } catch {
        if (budgetController.signal.aborted) return {};
        continue;
      }

      const plannerJob = jobs.find(job => job?.name === plannerName);
      if (
        !plannerJob
        || plannerJob.status !== "completed"
        || plannerJob.conclusion !== "success"
        || !Number.isInteger(Number(plannerJob.run_attempt))
        || Number(plannerJob.run_attempt) < 1
      ) {
        continue;
      }
      const manifestAttempt = mode === "attempt"
        ? candidate.attempt
        : Number(plannerJob.run_attempt);
      if (Number(plannerJob.run_attempt) !== manifestAttempt) {
        continue;
      }

      // Check which still-unmatched requested slices directly succeeded in this run.
      // In `latest` mode, `plannerJob.run_attempt` is the highest attempt that ran the planner,
      // so any job with `jobAttempt >= manifestAttempt` ran under that exact planner attempt.
      // In `attempt` mode, only jobs executed directly in `manifestAttempt` are eligible.
      const greenJobsByName = new Map();
      for (const job of jobs) {
        if (!job || job.status !== "completed" || job.conclusion !== "success") continue;
        const jobAttempt = Number(job.run_attempt);
        if (!Number.isInteger(jobAttempt) || jobAttempt < 1) continue;
        if (mode === "attempt" ? jobAttempt !== manifestAttempt : jobAttempt < manifestAttempt) continue;
        greenJobsByName.set(job.name, jobAttempt);
      }
      const matchingCandidates = [...remaining].filter(sliceId => {
        const def = currentManifest.slices[sliceId];
        return def && greenJobsByName.has(def.jobName);
      });
      if (matchingCandidates.length === 0) continue;

      if (budgetController.signal.aborted) return {};
      // Fetch and cryptographically validate this prior run's immutable manifest artifact.
      let priorManifest;
      try {
        const artifactName = `${prefix}-a${manifestAttempt}`;
        const fetched = await fetchManifestFromRun(client, ctx.repository, run.id, artifactName, {
          workflow: ctx.workflow,
          repository: ctx.repository,
          repoId: ctx.baseRepoId,
          prNumber: ctx.prNumber,
          runId: String(run.id),
          runAttempt: manifestAttempt,
          prHeadSha: run.head_sha,
        }, reqOpts);
        priorManifest = fetched.manifest;
      } catch {
        if (budgetController.signal.aborted) return {};
        continue;
      }

      for (const sliceId of matchingCandidates) {
        const cur = currentManifest.slices[sliceId];
        const prev = priorManifest.slices[sliceId];
        if (!cur || !prev) continue;
        if (prev.hash === cur.hash && prev.jobName === cur.jobName) {
          reusePlan[sliceId] = {
            runId: String(run.id),
            runAttempt: manifestAttempt,
            jobAttempt: greenJobsByName.get(cur.jobName),
            jobName: cur.jobName,
            hash: cur.hash,
            headSha: run.head_sha,
          };
          remaining.delete(sliceId);
        }
      }
    }

    return budgetController.signal.aborted ? {} : reusePlan;
  } finally {
    clearTimeout(budgetTimer);
  }
}

/**
 * Fail-closed verifier executed in the aggregate `ci` / `rust-crates` job.
 * Independently re-verifies PR trust, current manifest integrity, and every cited
 * direct-execution witness against the live GitHub Actions API.
 */
export async function verifyReusePlan({ client, ctx, reusePlan, manifestArtifactName, manifestSha256 }) {
  if (!reusePlan || typeof reusePlan !== "object" || Array.isArray(reusePlan)) {
    throw new Error("REUSE_PLAN must be a JSON object");
  }
  const entries = Object.entries(reusePlan);
  if (entries.length === 0) {
    return { verifiedCount: 0, slices: [] };
  }

  // Strictly forbid ANY reuse outside eligible same-repo pull_request runs.
  const eligibility = evaluateEligibility(ctx);
  if (!eligibility.eligible) {
    throw new Error(`Slice reuse forbidden: ${eligibility.reason}`);
  }
  if (ctx.reuseAllowed !== true && ctx.reuseAllowed !== "true") {
    throw new Error("REUSE_PLAN is non-empty while REUSE_ALLOWED is not true");
  }
  if (!manifestArtifactName || !manifestSha256 || !/^[0-9a-f]{64}$/.test(manifestSha256)) {
    throw new Error("Missing or invalid current manifest artifact metadata");
  }

  // 1. Live PR trust verification.
  const livePr = await fetchLivePrAndVerifySameRepo(client, ctx);
  const currentRunId = String(ctx.runId ?? "");
  if (!/^[1-9][0-9]*$/.test(currentRunId)) {
    throw new Error("Missing or invalid GITHUB_RUN_ID");
  }

  // 2. Download & verify THIS run's own immutable manifest artifact (bound to prHeadSha too).
  const currentFetched = await fetchManifestFromRun(client, ctx.repository, currentRunId, manifestArtifactName, {
    workflow: ctx.workflow,
    repository: ctx.repository,
    repoId: ctx.baseRepoId,
    prNumber: ctx.prNumber,
    runId: currentRunId,
    prHeadSha: ctx.prHeadSha,
  });
  if (currentFetched.rawSha !== manifestSha256) {
    throw new Error(`Current manifest SHA-256 mismatch (${currentFetched.rawSha} != ${manifestSha256})`);
  }
  const currentManifest = currentFetched.manifest;
  const currentAttempt = Number(currentManifest.runAttempt);
  const ctxAttempt = ctx.runAttempt != null ? Number(ctx.runAttempt) : null;
  if (
    !Number.isInteger(currentAttempt)
    || currentAttempt < 1
    || (ctxAttempt !== null && (!Number.isInteger(ctxAttempt) || currentAttempt > ctxAttempt))
  ) {
    throw new Error(`Invalid current manifest runAttempt (${currentManifest.runAttempt}; ctx=${ctx.runAttempt ?? "unset"})`);
  }

  // 3. Group witnesses by (runId, runAttempt) and verify each directly against GitHub API.
  const byRunAttempt = new Map();
  for (const [sliceId, witness] of entries) {
    if (!witness || typeof witness !== "object") {
      throw new Error(`Malformed witness for slice '${sliceId}'`);
    }
    const wRunId = String(witness.runId ?? "");
    const wAttempt = Number(witness.runAttempt ?? 0);
    const wJobAttempt = Number(witness.jobAttempt ?? wAttempt);
    if (
      !/^[1-9][0-9]*$/.test(wRunId)
      || !Number.isInteger(wAttempt) || wAttempt < 1
      || !Number.isInteger(wJobAttempt) || wJobAttempt < wAttempt
    ) {
      throw new Error(`Invalid witness runId/runAttempt/jobAttempt for slice '${sliceId}'`);
    }
    if (wRunId === currentRunId && (wAttempt >= currentAttempt || wJobAttempt >= currentAttempt)) {
      throw new Error(`Witness for '${sliceId}' illegally cites current or future attempt (${wRunId} attempt ${wAttempt}/${wJobAttempt})`);
    }
    const curDef = currentManifest.slices[sliceId];
    if (!curDef) {
      throw new Error(`Reused slice '${sliceId}' is absent from current run manifest`);
    }
    if (witness.hash !== curDef.hash || witness.jobName !== curDef.jobName) {
      throw new Error(`Witness for '${sliceId}' disagrees with current run manifest`);
    }
    const key = `${wRunId}:${wAttempt}`;
    if (!byRunAttempt.has(key)) byRunAttempt.set(key, { runId: wRunId, runAttempt: wAttempt, items: [] });
    byRunAttempt.get(key).items.push({ sliceId, witness, jobAttempt: wJobAttempt });
  }

  const plannerName = plannerJobNameFor(ctx.workflow);
  const prefix = artifactPrefixFor(ctx.workflow);
  const expectedWorkflowPath = `.github/workflows/${ctx.workflow}`;

  for (const group of byRunAttempt.values()) {
    const priorRun = await client.getJson(`/repos/${ctx.repository}/actions/runs/${group.runId}`);
    if (priorRun?.event !== "pull_request") {
      throw new Error(`Prior run ${group.runId} is not a pull_request event (event=${priorRun?.event})`);
    }
    if (String(priorRun?.repository?.id ?? "") !== String(ctx.baseRepoId)) {
      throw new Error(`Prior run ${group.runId} repository id does not match base repo`);
    }
    if (String(priorRun?.head_repository?.id ?? "") !== String(ctx.baseRepoId)) {
      throw new Error(`Prior run ${group.runId} head repository id does not match base repo`);
    }
    if (priorRun?.head_branch !== livePr.head?.ref) {
      throw new Error(`Prior run ${group.runId} branch '${priorRun?.head_branch}' != PR branch '${livePr.head?.ref}'`);
    }
    if (extractPrNumber(priorRun) !== Number(ctx.prNumber)) {
      throw new Error(`Prior run ${group.runId} does not belong to PR #${ctx.prNumber}`);
    }
    if (typeof priorRun?.path !== "string" || priorRun.path !== expectedWorkflowPath) {
      throw new Error(`Prior run ${group.runId} workflow path '${priorRun?.path ?? "missing"}' != '${expectedWorkflowPath}'`);
    }

    const jobsByAttempt = new Map();
    const getJobsForAttempt = async attempt => {
      if (!jobsByAttempt.has(attempt)) {
        const list = await client.listPaginated(
          `/repos/${ctx.repository}/actions/runs/${group.runId}/attempts/${attempt}/jobs`,
          "jobs",
          3,
        );
        jobsByAttempt.set(attempt, list);
      }
      return jobsByAttempt.get(attempt);
    };

    const plannerJobs = await getJobsForAttempt(group.runAttempt);
    const plannerJob = plannerJobs.find(job => job?.name === plannerName);
    if (
      !plannerJob
      || plannerJob.status !== "completed"
      || plannerJob.conclusion !== "success"
      || Number(plannerJob.run_attempt) !== group.runAttempt
    ) {
      throw new Error(`Prior run ${group.runId} attempt ${group.runAttempt} planner job '${plannerName}' did not succeed in that attempt`);
    }

    const priorFetched = await fetchManifestFromRun(
      client,
      ctx.repository,
      group.runId,
      `${prefix}-a${group.runAttempt}`,
      {
        workflow: ctx.workflow,
        repository: ctx.repository,
        repoId: ctx.baseRepoId,
        prNumber: ctx.prNumber,
        runId: group.runId,
        runAttempt: group.runAttempt,
        prHeadSha: priorRun.head_sha,
      },
    );
    const priorManifest = priorFetched.manifest;

    for (const { sliceId, witness, jobAttempt } of group.items) {
      // Cross-attempt planner/job desync guard: when a witness cites a job from a later
      // "Re-run failed jobs" attempt (jobAttempt > runAttempt), prove that NO attempt in
      // (runAttempt, jobAttempt] re-executed the planner job (e.g., via "Re-run all jobs"
      // after removing ci:train), which would have changed the slice inputs/mode.
      for (let a = group.runAttempt + 1; a <= jobAttempt; a += 1) {
        const midJobs = await getJobsForAttempt(a);
        const midPlanner = midJobs.find(job => job?.name === plannerName);
        if (midPlanner && (midPlanner.run_attempt == null || Number(midPlanner.run_attempt) > group.runAttempt)) {
          throw new Error(
            `Prior run ${group.runId} re-executed planner '${plannerName}' in attempt ${a}, invalidating cross-attempt witness (${group.runAttempt} -> ${jobAttempt}) for '${sliceId}'`,
          );
        }
      }

      const attemptJobs = await getJobsForAttempt(jobAttempt);
      const targetJob = attemptJobs.find(job => job?.name === witness.jobName);
      if (
        !targetJob
        || targetJob.status !== "completed"
        || targetJob.conclusion !== "success"
        || Number(targetJob.run_attempt) !== jobAttempt
      ) {
        throw new Error(
          `Prior run ${group.runId} attempt ${jobAttempt} job '${witness.jobName}' did not directly succeed (status=${targetJob?.status ?? "missing"}, conclusion=${targetJob?.conclusion ?? "missing"}, run_attempt=${targetJob?.run_attempt ?? "missing"})`,
        );
      }
      const prevDef = priorManifest.slices[sliceId];
      if (!prevDef || prevDef.hash !== witness.hash || prevDef.jobName !== witness.jobName) {
        throw new Error(`Prior run ${group.runId} manifest hash mismatch for slice '${sliceId}'`);
      }
    }
  }

  return { verifiedCount: entries.length, slices: entries.map(([id]) => id).sort(compareAscii) };
}

/* -------------------------------------------------------------------------- */
/* CLI Output & Workflow Planning Wiring                                      */
/* -------------------------------------------------------------------------- */

function writeOutputs(outputPath, map) {
  if (!outputPath) return;
  const lines = [];
  for (const [key, value] of Object.entries(map)) {
    const str = String(value);
    if (str.includes("\n")) {
      throw new Error(`Refusing multiline output for ${key}`);
    }
    lines.push(`${key}=${str}`);
  }
  appendFileSync(outputPath, `${lines.join("\n")}\n`);
}

function defaultFreshOutputs(workflow, counts) {
  if (workflow === "ci.yml") {
    const fullShards = n => JSON.stringify(Array.from({ length: n }, (_, i) => i + 1));
    return {
      reuse_allowed: "false",
      manifest_ready: "false",
      manifest_artifact_name: "",
      manifest_sha256: "",
      reuse_plan: "{}",
      run_static: "true",
      run_gates: "true",
      run_test: "true",
      run_test_changed: "true",
      run_docker_smoke: "true",
      run_keyring_smoke: "true",
      run_npm_global_smoke: "true",
      run_docs_site_build: "true",
      run_desktop_shell: "true",
      run_setup_action: "true",
      run_remote_helper: "true",
      run_platform_windows: "true",
      run_platform_macos: "true",
      test_shards: fullShards(counts.linuxShards),
      windows_shards: fullShards(counts.windowsShards),
      macos_shards: fullShards(counts.macosShards),
    };
  }
  return {
    reuse_allowed: "false",
    manifest_ready: "false",
    manifest_artifact_name: "",
    manifest_sha256: "",
    reuse_plan: "{}",
    run_check: "true",
    run_package: "true",
    run_parity: "true",
    run_netns_parity: "true",
  };
}

function formatReuseSummary(workflow, requestedSliceIds, slices, reusePlan, note) {
  const reusedCount = requestedSliceIds.filter(id => Boolean(reusePlan[id])).length;
  const lines = [
    `### Incremental Slice Reuse (\`${workflow}\`): ${reusedCount}/${requestedSliceIds.length} slices reused`,
    "",
  ];
  if (note) lines.push(`> ${note}`, "");
  if (requestedSliceIds.length > 0) {
    lines.push("| Slice | Job | Decision | Hash |", "|---|---|---|---|");
    for (const id of requestedSliceIds) {
      const def = slices[id];
      const w = reusePlan[id];
      const decision = w ? `reused (run \`${w.runId}\` attempt ${w.runAttempt})` : "fresh";
      const shortHash = def ? def.hash.slice(0, 19) : "n/a";
      lines.push(`| \`${id}\` | ${def?.jobName ?? id} | ${decision} | \`${shortHash}\` |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function envBool(env, name) {
  return env[name] === "true";
}

function envPositiveInt(env, name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function buildContextFromEnv(env, workflow) {
  return {
    workflow,
    eventName: env.EVENT_NAME ?? "",
    repository: env.GITHUB_REPOSITORY ?? "",
    runId: env.GITHUB_RUN_ID ?? "",
    runAttempt: envPositiveInt(env, "GITHUB_RUN_ATTEMPT", 1),
    actor: env.GITHUB_ACTOR ?? "",
    prNumber: env.PR_NUMBER ?? "",
    prHeadSha: env.PR_HEAD_SHA ?? "",
    headRef: env.PR_HEAD_REF ?? "",
    baseRef: env.PR_BASE_REF ?? "",
    headRepoFullName: env.PR_HEAD_REPO_FULL_NAME ?? "",
    headRepoId: env.PR_HEAD_REPO_ID ?? "",
    baseRepoId: env.PR_BASE_REPO_ID ?? "",
    prAuthor: env.PR_AUTHOR ?? "",
    noReuseLabel: envBool(env, "NO_REUSE_LABEL") || envBool(env, "WANT_NO_REUSE"),
    reuseAllowed: envBool(env, "REUSE_ALLOWED"),
    ghToken: env.GH_TOKEN ?? "",
  };
}

export function requestedCiSlices(env, counts) {
  const ciScope = envBool(env, "CI_SCOPE");
  const fastLane = envBool(env, "FAST_LANE");
  const guiChanged = envBool(env, "GUI_CHANGED");
  const docs = envBool(env, "DOCS_SCOPE");
  const packaging = envBool(env, "PACKAGING_SCOPE");
  const desktop = envBool(env, "DESKTOP_SCOPE");
  const native = envBool(env, "NATIVE_SCOPE");
  const docker = envBool(env, "DOCKER_SCOPE");
  const keyring = envBool(env, "KEYRING_SCOPE");
  const setupAction = envBool(env, "SETUP_ACTION_SCOPE");
  const remoteHelper = envBool(env, "REMOTE_HELPER_SCOPE");
  const wantTrain = envBool(env, "WANT_TRAIN");
  const windowsSensitive = envBool(env, "WINDOWS_SENSITIVE");
  const wantWindows = envBool(env, "WANT_WINDOWS") || (wantTrain && windowsSensitive);
  const wantMacos = envBool(env, "WANT_MACOS");

  const requested = ["static"];
  if (ciScope) {
    // When GUI_CHANGED=true, `gates` uploads commit-specific `dashboard-preview-${{ github.sha }}`,
    // so keep `gates` fresh instead of reusing an earlier run.
    if (!guiChanged) requested.push("gates");
    if (fastLane) {
      requested.push("test-changed");
    } else {
      for (let s = 1; s <= counts.linuxShards; s += 1) requested.push(`test:${s}/${counts.linuxShards}`);
    }
    if (docker) requested.push("docker-smoke");
    if (keyring) requested.push("keyring-smoke");
    if (native || desktop) requested.push("desktop-shell");
  }
  if (packaging) requested.push("npm-global-smoke");
  if (docs) requested.push("docs-site-build");
  if (setupAction) requested.push("setup-action");
  if (remoteHelper) requested.push("remote-helper");
  if (wantWindows) {
    for (let s = 1; s <= counts.windowsShards; s += 1) requested.push(`platform-windows:${s}/${counts.windowsShards}`);
  }
  if (wantMacos) {
    for (let s = 1; s <= counts.macosShards; s += 1) requested.push(`platform-macos:${s}/${counts.macosShards}`);
  }
  return { requested, wantWindows, wantMacos };
}

function requestedRustSlices(env) {
  const requested = [];
  if ((env.RUST_CRATES ?? "").trim().length > 0) requested.push("rust-check");
  if (envBool(env, "RUST_PACKAGE")) requested.push("rust-package");
  if (envBool(env, "RUST_PARITY")) requested.push("rust-parity");
  if (envBool(env, "RUST_NETNS")) requested.push("rust-netns-parity");
  return requested;
}

async function runPlanCli({ workflow, manifestOut, githubOutput, summaryOut, rootDir, env }) {
  const counts = {
    linuxShards: envPositiveInt(env, "LINUX_SHARDS", 4),
    windowsShards: envPositiveInt(env, "WINDOWS_SHARDS", 8),
    macosShards: envPositiveInt(env, "MACOS_SHARDS", 4),
  };
  const fallback = defaultFreshOutputs(workflow, counts);
  const ctx = buildContextFromEnv(env, workflow);
  const eligibility = evaluateEligibility(ctx);

  if (!eligibility.eligible) {
    console.log(`slice-reuse: disabled (${eligibility.reason})`);
    writeOutputs(githubOutput, fallback);
    if (summaryOut && ctx.eventName === "pull_request") {
      appendFileSync(summaryOut, `**Incremental Slice Reuse**: disabled (${eligibility.reason}).\n\n`);
    }
    return 0;
  }

  try {
    const client = createGitHubClient({ token: ctx.ghToken, apiBase: env.GITHUB_API_URL || "https://api.github.com" });
    // Re-verify live PR trust before planning reuse (fail open on any error).
    await fetchLivePrAndVerifySameRepo(client, ctx);

    const allEntries = readGitTree(rootDir, "HEAD");
    const mergeCommitSha = safeGitRevParse(rootDir, "HEAD");
    const mergeTreeSha = safeGitRevParse(rootDir, "HEAD^{tree}");
    const baseParentSha = safeGitRevParse(rootDir, "HEAD^1^{commit}");

    let slices;
    let requestedSliceIds;
    if (workflow === "ci.yml") {
      const { requested, wantWindows, wantMacos } = requestedCiSlices(env, counts);
      requestedSliceIds = requested;
      const durationsPath = resolve(rootDir, "scripts/ci/test-durations.tsv");
      const winDurationsPath = resolve(rootDir, "scripts/ci/test-durations.windows.tsv");
      const baseRosterSha = baseParentSha ? safeGitRevParse(rootDir, `${baseParentSha}:scripts/arch/test-behavior-roster.txt`) : "";
      const changedFiles = baseParentSha ? safeGitDiffNames(rootDir, baseParentSha, "HEAD") : null;
      slices = computeCiSliceHashes(allEntries, {
        rootDir,
        eventName: ctx.eventName,
        ciScope: envBool(env, "CI_SCOPE"),
        fastLane: envBool(env, "FAST_LANE"),
        guiChanged: envBool(env, "GUI_CHANGED"),
        desktopScope: envBool(env, "DESKTOP_SCOPE"),
        windowsRequested: wantWindows,
        macosRequested: wantMacos,
        linuxShards: counts.linuxShards,
        windowsShards: counts.windowsShards,
        macosShards: counts.macosShards,
        durationsTsv: existsSync(durationsPath) ? readFileSync(durationsPath, "utf8") : "",
        windowsDurationsTsv: existsSync(winDurationsPath) ? readFileSync(winDurationsPath, "utf8") : "",
        baseRosterSha,
        prHeadSha: ctx.prHeadSha,
        changedFiles,
      });
    } else {
      requestedSliceIds = requestedRustSlices(env);
      slices = computeRustSliceHashes(allEntries, {
        crates: env.RUST_CRATES ?? "",
        bun: envBool(env, "RUST_BUN"),
        wasm: envBool(env, "RUST_WASM"),
      });
    }

    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      workflow,
      repository: ctx.repository,
      repoId: String(ctx.baseRepoId),
      prNumber: Number(ctx.prNumber),
      headRef: ctx.headRef,
      baseRef: ctx.baseRef,
      runId: String(ctx.runId),
      runAttempt: ctx.runAttempt,
      prHeadSha: ctx.prHeadSha,
      mergeCommitSha,
      mergeTreeSha,
      slices,
    };

    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestSha256 = createHash("sha256").update(manifestText, "utf8").digest("hex");
    const artifactName = `${artifactPrefixFor(workflow)}-a${ctx.runAttempt}`;

    if (manifestOut) {
      mkdirSync(dirname(manifestOut), { recursive: true });
      writeFileSync(manifestOut, manifestText, "utf8");
    }

    let reusePlan = {};
    let note = "";
    try {
      reusePlan = await findReusedSlices({ client, ctx, currentManifest: manifest, requestedSliceIds });
    } catch (error) {
      note = `API lookup failed open (${error instanceof Error ? error.message : String(error)}); running all slices freshly.`;
      console.log(`::warning::slice-reuse: ${note}`);
      reusePlan = {};
    }

    const outputs = {
      ...fallback,
      reuse_allowed: "true",
      manifest_ready: "true",
      manifest_artifact_name: artifactName,
      manifest_sha256: manifestSha256,
      reuse_plan: JSON.stringify(reusePlan),
    };

    if (workflow === "ci.yml") {
      const scalarMap = [
        ["static", "run_static"],
        ["gates", "run_gates"],
        ["test-changed", "run_test_changed"],
        ["docker-smoke", "run_docker_smoke"],
        ["keyring-smoke", "run_keyring_smoke"],
        ["npm-global-smoke", "run_npm_global_smoke"],
        ["docs-site-build", "run_docs_site_build"],
        ["desktop-shell", "run_desktop_shell"],
        ["setup-action", "run_setup_action"],
        ["remote-helper", "run_remote_helper"],
      ];
      for (const [sliceId, outKey] of scalarMap) {
        outputs[outKey] = reusePlan[sliceId] ? "false" : "true";
      }

      const matrixMap = [
        ["test", counts.linuxShards, "run_test", "test_shards"],
        ["platform-windows", counts.windowsShards, "run_platform_windows", "windows_shards"],
        ["platform-macos", counts.macosShards, "run_platform_macos", "macos_shards"],
      ];
      for (const [prefixId, total, runKey, shardsKey] of matrixMap) {
        const allIds = Array.from({ length: total }, (_, i) => i + 1);
        const remainingShards = allIds.filter(s => !reusePlan[`${prefixId}:${s}/${total}`]);
        if (remainingShards.length === 0) {
          outputs[runKey] = "false";
          // Keep matrix output non-empty defensively even when job is skipped.
          outputs[shardsKey] = JSON.stringify(allIds);
        } else {
          outputs[runKey] = "true";
          outputs[shardsKey] = JSON.stringify(remainingShards);
        }
      }
    } else {
      outputs.run_check = reusePlan["rust-check"] ? "false" : "true";
      outputs.run_package = reusePlan["rust-package"] ? "false" : "true";
      outputs.run_parity = reusePlan["rust-parity"] ? "false" : "true";
      outputs.run_netns_parity = reusePlan["rust-netns-parity"] ? "false" : "true";
    }

    writeOutputs(githubOutput, outputs);
    const summary = formatReuseSummary(workflow, requestedSliceIds, slices, reusePlan, note);
    console.log(summary);
    if (summaryOut) appendFileSync(summaryOut, `${summary}\n`);
    return 0;
  } catch (error) {
    // Fail-open in planner: any unexpected error runs all slices freshly.
    const msg = error instanceof Error ? error.message : String(error);
    console.log(`::warning::slice-reuse plan failed open: ${msg}`);
    writeOutputs(githubOutput, fallback);
    if (summaryOut) {
      appendFileSync(summaryOut, `**Incremental Slice Reuse**: failed open (${msg}); running all slices freshly.\n\n`);
    }
    return 0;
  }
}

async function runVerifyCli({ workflow, env }) {
  const ctx = buildContextFromEnv(env, workflow);
  const rawPlan = (env.REUSE_PLAN ?? "").trim();
  const parsedPlan = rawPlan === "" ? {} : JSON.parse(rawPlan);
  const client = createGitHubClient({ token: ctx.ghToken, apiBase: env.GITHUB_API_URL || "https://api.github.com" });
  const result = await verifyReusePlan({
    client,
    ctx,
    reusePlan: parsedPlan,
    manifestArtifactName: env.MANIFEST_ARTIFACT_NAME ?? "",
    manifestSha256: env.MANIFEST_SHA256 ?? "",
  });
  console.log(`slice-reuse verify: verified ${result.verifiedCount} reused slice(s) [${result.slices.join(", ")}]`);
  return 0;
}

function parseCli(argv) {
  const subcommand = argv[0];
  let workflow = "";
  let manifestOut = "";
  let githubOutput = process.env.GITHUB_OUTPUT ?? "";
  let summaryOut = process.env.GITHUB_STEP_SUMMARY ?? "";

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--workflow") workflow = next();
    else if (arg === "--manifest-out") manifestOut = next();
    else if (arg === "--github-output") githubOutput = next();
    else if (arg === "--summary-out") summaryOut = next();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!SUPPORTED_WORKFLOWS.includes(workflow)) {
    throw new Error(`--workflow must be one of: ${SUPPORTED_WORKFLOWS.join(", ")}`);
  }
  return { subcommand, workflow, manifestOut, githubOutput, summaryOut };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    try {
      const cli = parseCli(process.argv.slice(2));
      if (cli.subcommand === "plan") {
        process.exitCode = await runPlanCli({ ...cli, rootDir: process.cwd(), env: process.env });
      } else if (cli.subcommand === "verify") {
        process.exitCode = await runVerifyCli({ ...cli, env: process.env });
      } else {
        console.error("usage: slice-reuse.mjs <plan|verify> --workflow <ci.yml|rust-crates.yml> [--manifest-out <path>]");
        process.exitCode = 64;
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`::error::slice-reuse failed: ${msg}`);
      process.exitCode = 1;
    }
  })();
}
