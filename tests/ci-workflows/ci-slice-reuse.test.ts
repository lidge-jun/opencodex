import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  REPO_WIDE_TESTS_SCANNERS,
  SCHEMA_VERSION,
  computeCiSliceHashes,
  computeDurationShards,
  computeRustSliceHashes,
  crc32,
  createGitHubClient,
  evaluateEligibility,
  findReusedSlices,
  isDisallowedUser,
  parseZipSingleEntry,
  requestedCiSlices,
  verifyReusePlan,
} from "../../scripts/ci/slice-reuse.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

/** Build a real ZIP archive in memory, optionally using bit-3 streaming data descriptors (like actions/upload-artifact). */
function buildTestZip(entries: Array<{ name: string; content: Buffer; method?: 0 | 8; dataDescriptor?: boolean; corruptCrc?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.content;
    const compressed = method === 8 ? deflateRawSync(raw) : raw;
    const checksum = entry.corruptCrc ? ((crc32(raw) ^ 0xffffffff) >>> 0) : crc32(raw);
    const flags = entry.dataDescriptor ? 0x0008 : 0x0000;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(entry.dataDescriptor ? 0 : checksum, 14);
    lfh.writeUInt32LE(entry.dataDescriptor ? 0 : compressed.length, 18);
    lfh.writeUInt32LE(entry.dataDescriptor ? 0 : raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const dd = entry.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (entry.dataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(checksum, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(raw.length, 12);
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(checksum, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compressed, dd);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length + dd.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const BASE_CTX = {
  workflow: "ci.yml",
  eventName: "pull_request",
  repository: "lidge-jun/opencodex",
  runId: "2002",
  runAttempt: 1,
  actor: "lidge-jun",
  prNumber: 42,
  prHeadSha: "b".repeat(40),
  headRef: "feat/ci-revamp",
  baseRef: "dev",
  headRepoFullName: "lidge-jun/opencodex",
  headRepoId: "999",
  baseRepoId: "999",
  prAuthor: "lidge-jun",
  noReuseLabel: false,
  reuseAllowed: true,
  ghToken: "ghs_fixture_token",
};

describe("slice-reuse eligibility and trust boundary", () => {
  test("admits only same-repo non-bot pull_request runs without ci:no-reuse", () => {
    expect(evaluateEligibility(BASE_CTX).eligible).toBe(true);
    expect(evaluateEligibility({ ...BASE_CTX, workflow: "rust-crates.yml" }).eligible).toBe(true);
  });

  test("rejects external forks, Dependabot/Renovate, non-PR events, unsupported workflows, and ci:no-reuse", () => {
    const rejected: Array<[string, Record<string, unknown>]> = [
      ["external fork repo id", { headRepoId: "888" }],
      ["external fork repo name", { headRepoFullName: "attacker/opencodex" }],
      ["deleted fork null repo", { headRepoId: "", headRepoFullName: "" }],
      ["dependabot actor", { actor: "dependabot[bot]" }],
      ["dependabot PR author", { prAuthor: "dependabot[bot]" }],
      ["dependabot-preview author", { prAuthor: "dependabot-preview[bot]" }],
      ["renovate author", { prAuthor: "renovate[bot]" }],
      ["github-actions actor", { actor: "github-actions[bot]" }],
      ["dev push event", { eventName: "push" }],
      ["workflow_dispatch release lane", { eventName: "workflow_dispatch" }],
      ["schedule event", { eventName: "schedule" }],
      ["merge_group event", { eventName: "merge_group" }],
      ["windows-full workflow", { workflow: "windows-full.yml" }],
      ["service-lifecycle workflow", { workflow: "service-lifecycle.yml" }],
      ["release workflow", { workflow: "release.yml" }],
      ["ci:no-reuse label", { noReuseLabel: true }],
      ["missing GH_TOKEN", { ghToken: "" }],
      ["invalid PR head SHA", { prHeadSha: "not-a-sha" }],
    ];
    for (const [label, patch] of rejected) {
      expect(evaluateEligibility({ ...BASE_CTX, ...patch }).eligible, label).toBe(false);
    }
    expect(isDisallowedUser("Dependabot[bot]")).toBe(true);
    expect(isDisallowedUser("lidge-jun")).toBe(false);
  });
});

describe("Central-Directory ZIP manifest parser", () => {
  test("parses stored, deflated, and bit-3 data-descriptor ZIPs produced by actions/upload-artifact", () => {
    const payload = Buffer.from(JSON.stringify({ schemaVersion: 1, ok: true }), "utf8");
    for (const opts of [
      { method: 0 as const, dataDescriptor: false },
      { method: 8 as const, dataDescriptor: false },
      { method: 8 as const, dataDescriptor: true },
    ]) {
      const zip = buildTestZip([{ name: "ci-slice-manifest.json", content: payload, ...opts }]);
      const parsed = parseZipSingleEntry(zip);
      expect(parsed.fileName).toBe("ci-slice-manifest.json");
      expect(JSON.parse(parsed.text)).toEqual({ schemaVersion: 1, ok: true });
    }
  });

  test("rejects CRC tampering, multi-entry ZIPs, path traversal, and zip bombs", () => {
    const payload = Buffer.from('{"ok":true}', "utf8");
    expect(() => parseZipSingleEntry(buildTestZip([{ name: "m.json", content: payload, corruptCrc: true }]))).toThrow(/CRC-32/);
    expect(() => parseZipSingleEntry(buildTestZip([
      { name: "a.json", content: payload },
      { name: "b.json", content: payload },
    ]))).toThrow(/exactly 1/);
    expect(() => parseZipSingleEntry(buildTestZip([{ name: "../escape.json", content: payload }]))).toThrow(/filename/);
    expect(() => parseZipSingleEntry(buildTestZip([{ name: "manifest.txt", content: payload }]))).toThrow(/filename/);
    // Zip bomb: highly compressible zeros exceeding 2 MiB uncompressed cap despite tiny compressed size.
    const bomb = buildTestZip([{ name: "bomb.json", content: Buffer.alloc(3 * 1024 * 1024, 0x20), method: 8 }]);
    expect(bomb.length).toBeLessThan(10_000);
    expect(() => parseZipSingleEntry(bomb)).toThrow(/exceeds/);

    // Central Directory filename exceeding EOCD offset MUST fail closed.
    const validForBounds = Buffer.from(buildTestZip([{ name: "m.json", content: Buffer.from("{}") }]));
    const eocdPos = validForBounds.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const cdPos = validForBounds.readUInt32LE(eocdPos + 16);
    validForBounds.writeUInt16LE(500, cdPos + 28);
    expect(() => parseZipSingleEntry(validForBounds)).toThrow(/Central Directory bounds/);
  });
});

describe("GitHub artifact download redirect security", () => {
  test("strips Authorization header on cross-origin 302 Azure Blob redirect and refuses non-HTTPS redirects", async () => {
    const seenAuth: Array<string | null> = [];
    const zip = buildTestZip([{ name: "m.json", content: Buffer.from("{}", "utf8") }]);
    const client = createGitHubClient({
      token: "secret_token_never_leak",
      fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get("authorization"));
        if (String(url).includes("/artifacts/77/zip")) {
          return new Response(null, { status: 302, headers: { location: "https://blob.core.windows.net/signed/m.zip" } });
        }
        return new Response(zip, { status: 200 });
      },
    });
    const downloaded = await client.downloadArtifactZip("lidge-jun/opencodex", 77);
    expect(downloaded.equals(zip)).toBe(true);
    expect(seenAuth).toEqual(["Bearer secret_token_never_leak", null]);

    const unsafeClient = createGitHubClient({
      token: "secret",
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "http://evil.example/m.zip" } }),
    });
    await expect(unsafeClient.downloadArtifactZip("lidge-jun/opencodex", 77)).rejects.toThrow(/Unsafe or missing/);
  });
});

describe("deterministic slice hashing and invalidation", () => {
  const sampleTree = (overrides: Record<string, string> = {}) => {
    const base: Record<string, string> = {
      ".github/workflows/ci.yml": "111",
      ".github/workflows/rust-crates.yml": "112",
      ".github/actions/setup-project-bun/action.yml": "113",
      "package.json": "114",
      "bun.lock": "115",
      "bunfig.toml": "116",
      "tsconfig.json": "117",
      "scripts/ci/slice-reuse.mjs": "118",
      "scripts/test.ts": "119",
      "src/router.ts": "201",
      "gui/src/App.tsx": "202",
      "docs-site/src/index.mdx": "203",
      "desktop/src-tauri/src/main.rs": "204",
      "native/ocx-host/src/lib.rs": "205",
      "native/ocx-child/src/lib.rs": "206",
      "tests/preload.ts": "300",
      "tests/helpers/repo-root.ts": "301",
      "tests/e2e-style/parity-pool-d12.test.ts": "302",
      "tests/providers/a.test.ts": "311",
      "tests/providers/b.test.ts": "312",
      "tests/server/c.test.ts": "313",
      "tests/server/d.test.ts": "314",
      "tests/storage/api-storage.test.ts": "315",
      "tests/test-layout.test.ts": "316",
      ...overrides,
    };
    return Object.entries(base)
      .filter(([, sha]) => sha !== "")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, sha]) => ({ mode: "100644", type: "blob", sha, path }));
  };

  test("editing one test file invalidates only its owning Linux shard (and static/test-changed), keeping other shards, gates, and smokes identical", () => {
    const durations = [
      "4000\ttests/providers/a.test.ts",
      "3000\ttests/providers/b.test.ts",
      "2000\ttests/server/c.test.ts",
      "1000\ttests/server/d.test.ts",
    ].join("\n");
    const shards = computeDurationShards(
      ["tests/providers/a.test.ts", "tests/providers/b.test.ts", "tests/server/c.test.ts", "tests/server/d.test.ts"],
      durations,
      4,
    );
    expect(shards.get(1)).toEqual(["tests/providers/a.test.ts"]);
    expect(shards.get(2)).toEqual(["tests/providers/b.test.ts"]);

    const before = computeCiSliceHashes(sampleTree(), { durationsTsv: durations, changedFiles: ["tests/providers/a.test.ts"] });
    const after = computeCiSliceHashes(sampleTree({ "tests/providers/a.test.ts": "999" }), { durationsTsv: durations, changedFiles: ["tests/providers/a.test.ts"] });

    expect(after["test:1/4"]!.hash).not.toBe(before["test:1/4"]!.hash);
    expect(after["test:2/4"]!.hash).toBe(before["test:2/4"]!.hash);
    expect(after["test:3/4"]!.hash).toBe(before["test:3/4"]!.hash);
    expect(after["test:4/4"]!.hash).toBe(before["test:4/4"]!.hash);
    expect(after.gates!.hash).toBe(before.gates!.hash);
    expect(after["docker-smoke"]!.hash).toBe(before["docker-smoke"]!.hash);
    expect(after["docs-site-build"]!.hash).toBe(before["docs-site-build"]!.hash);
    expect(after["desktop-shell"]!.hash).toBe(before["desktop-shell"]!.hash);
    expect(after.static!.hash).not.toBe(before.static!.hash);
  });

  test("lockfile, workflow, and shared test helper changes invalidate every slice; Stage 1 vs Stage 2 gates hashes differ", () => {
    const base = computeCiSliceHashes(sampleTree(), { fastLane: false });
    const lockChanged = computeCiSliceHashes(sampleTree({ "bun.lock": "deadbeef" }), { fastLane: false });
    const workflowChanged = computeCiSliceHashes(sampleTree({ ".github/workflows/ci.yml": "deadbeef" }), { fastLane: false });
    for (const sliceId of Object.keys(base)) {
      expect(lockChanged[sliceId]!.hash, `bun.lock -> ${sliceId}`).not.toBe(base[sliceId]!.hash);
      expect(workflowChanged[sliceId]!.hash, `ci.yml -> ${sliceId}`).not.toBe(base[sliceId]!.hash);
    }

    const stage1Gates = computeCiSliceHashes(sampleTree(), { fastLane: true, changedFiles: ["src/router.ts"] }).gates!.hash;
    const stage2Gates = computeCiSliceHashes(sampleTree(), { fastLane: false, changedFiles: ["src/router.ts"] }).gates!.hash;
    expect(stage1Gates).not.toBe(stage2Gates);

    const rustOnlyDesktop = computeCiSliceHashes(sampleTree(), { desktopScope: false })["desktop-shell"]!.hash;
    const packagedDesktop = computeCiSliceHashes(sampleTree(), { desktopScope: true })["desktop-shell"]!.hash;
    expect(rustOnlyDesktop).not.toBe(packagedDesktop);
  });

  test("rust-crates slice hashes keep netns-parity reusable across unrelated tests/ edits and invalidate on src/ or e2e edits", () => {
    const before = computeRustSliceHashes(sampleTree(), { crates: "native/ocx-host" });
    const testOnly = computeRustSliceHashes(sampleTree({ "tests/providers/a.test.ts": "999" }), { crates: "native/ocx-host" });
    const srcEdit = computeRustSliceHashes(sampleTree({ "src/router.ts": "999" }), { crates: "native/ocx-host" });
    expect(testOnly["rust-netns-parity"]!.hash).toBe(before["rust-netns-parity"]!.hash);
    expect(srcEdit["rust-netns-parity"]!.hash).not.toBe(before["rust-netns-parity"]!.hash);
    expect(srcEdit["rust-check"]!.hash).toBe(before["rust-check"]!.hash);

    // Additional closure coverage: desktop/app affect gates; standalone.ts affects keyring-smoke;
    // non-test support files under tests/ affect shards; fixtures & .cargo/ affect desktop-shell, remote-helper & rust-crates;
    // scripts/ affect npm-global-smoke; data/ and tsconfig.json affect rust-parity & rust-netns-parity;
    // bun=true rust-check invalidates on src/ & tsconfig.json; cross-shard test readers invalidate their owning shard.
    const extendedTree = (ov: Record<string, string> = {}) => sampleTree({
      ".cargo/config.toml": "cg1",
      "rustfmt.toml": "rf1",
      ".rustfmt.toml": "rf2",
      "app/Sources/Menu.swift": "a1",
      "src/lib/standalone.ts": "a2",
      "src/lib/test-home-guard.ts": "hg1",
      "src/adapters/codebuddy/mcp-server.ts": "cb1",
      "scripts/generate-compatibility-version.ts": "a3",
      "scripts/test-temp.ts": "tt1",
      "tests/fake-codex-server.ts": "a4",
      "tests/fixtures/runtime-capabilities.json": "a5",
      "tests/fixtures/desktop-login-registration-cases.json": "a5b",
      "data/providers/openai.json": "a6",
      ".npmignore": "a7",
      "tests/ci-workflows/netns-parity-e2e.test.ts": "t1",
      "tests/e2e-style/parity-acp-cli.test.ts": "t2",
      "tests/ci-workflows/ci-scope-gaps.test.ts": "t3",
      "tests/lib/ocx-core-shared-vectors.test.ts": "t4",
      "tests/lib/ocx-js-semantics.test.ts": "t5",
      "tests/ci-workflows/rust-crates-workflow.test.ts": "t6",
      "tests/ci-workflows/package-native-sources.test.ts": "t7",
      ...ov,
    });
    const extBase = computeCiSliceHashes(extendedTree(), { fastLane: false });
    expect(computeCiSliceHashes(extendedTree({ "desktop/src-tauri/src/main.rs": "z" }), { fastLane: false }).gates!.hash).not.toBe(extBase.gates!.hash);
    expect(computeCiSliceHashes(extendedTree({ "app/Sources/Menu.swift": "z" }), { fastLane: false }).gates!.hash).not.toBe(extBase.gates!.hash);
    expect(computeCiSliceHashes(extendedTree({ "src/lib/standalone.ts": "z" }), { fastLane: false })["keyring-smoke"]!.hash).not.toBe(extBase["keyring-smoke"]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "scripts/generate-compatibility-version.ts": "z" }), { fastLane: false })["npm-global-smoke"]!.hash).not.toBe(extBase["npm-global-smoke"]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "tests/fake-codex-server.ts": "z" }), { fastLane: false })["test:1/4"]!.hash).not.toBe(extBase["test:1/4"]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "tests/fixtures/runtime-capabilities.json": "z" }), { fastLane: false })["remote-helper"]!.hash).not.toBe(extBase["remote-helper"]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "tests/fixtures/desktop-login-registration-cases.json": "z" }), { fastLane: false })["desktop-shell"]!.hash).not.toBe(extBase["desktop-shell"]!.hash);

    // .cargo/config.toml and rustfmt.toml edits invalidate Cargo-invoking CI slices while keeping non-Cargo slices unchanged.
    const cargoCiMutated = computeCiSliceHashes(extendedTree({ ".cargo/config.toml": "z" }), { fastLane: false });
    expect(cargoCiMutated["desktop-shell"]!.hash).not.toBe(extBase["desktop-shell"]!.hash);
    expect(cargoCiMutated["remote-helper"]!.hash).not.toBe(extBase["remote-helper"]!.hash);
    expect(cargoCiMutated.gates!.hash).toBe(extBase.gates!.hash);
    expect(cargoCiMutated["docs-site-build"]!.hash).toBe(extBase["docs-site-build"]!.hash);
    expect(cargoCiMutated["keyring-smoke"]!.hash).toBe(extBase["keyring-smoke"]!.hash);
    for (const fmtFile of ["rustfmt.toml", ".rustfmt.toml"] as const) {
      const fmtCiMutated = computeCiSliceHashes(extendedTree({ [fmtFile]: "z" }), { fastLane: false });
      expect(fmtCiMutated["desktop-shell"]!.hash, `${fmtFile} -> desktop-shell`).not.toBe(extBase["desktop-shell"]!.hash);
      expect(fmtCiMutated["remote-helper"]!.hash, `${fmtFile} -> remote-helper`).not.toBe(extBase["remote-helper"]!.hash);
      expect(fmtCiMutated.gates!.hash, `${fmtFile} -> gates`).toBe(extBase.gates!.hash);
    }

    // Cross-shard test readers must invalidate whichever shard owns the reader when its target test file changes.
    const shardOwning = (testPath: string) => {
      const files = extendedTree().map(e => e.path).filter(p => /^tests\/.+\.test\.ts$/.test(p) && p !== "tests/storage/api-storage.test.ts" && p !== "tests/test-layout.test.ts");
      const assigns = computeDurationShards(files, "", 4);
      for (const [s, list] of assigns) if (list.includes(testPath)) return `test:${s}/4`;
      throw new Error(`not assigned: ${testPath}`);
    };
    const netnsOwner = shardOwning("tests/ci-workflows/netns-parity-e2e.test.ts");
    const gapsOwner = shardOwning("tests/ci-workflows/ci-scope-gaps.test.ts");
    const rustWfOwner = shardOwning("tests/ci-workflows/rust-crates-workflow.test.ts");
    expect(computeCiSliceHashes(extendedTree({ "tests/e2e-style/parity-acp-cli.test.ts": "z" }), { fastLane: false })[netnsOwner]!.hash).not.toBe(extBase[netnsOwner]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "tests/lib/ocx-core-shared-vectors.test.ts": "z" }), { fastLane: false })[gapsOwner]!.hash).not.toBe(extBase[gapsOwner]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "tests/lib/ocx-js-semantics.test.ts": "z" }), { fastLane: false })[gapsOwner]!.hash).not.toBe(extBase[gapsOwner]!.hash);
    expect(computeCiSliceHashes(extendedTree({ "tests/ci-workflows/package-native-sources.test.ts": "z" }), { fastLane: false })[rustWfOwner]!.hash).not.toBe(extBase[rustWfOwner]!.hash);

    // Single shared baseline for rust-crates assertions; each comparison mutates only the single file under test.
    const rustExtBase = computeRustSliceHashes(extendedTree(), { crates: "native/ocx-protocol" });
    for (const cfgFile of [".cargo/config.toml", "rustfmt.toml", ".rustfmt.toml"] as const) {
      const rustCfgMutated = computeRustSliceHashes(extendedTree({ [cfgFile]: "z" }), { crates: "native/ocx-protocol" });
      for (const sliceId of ["rust-check", "rust-package", "rust-parity", "rust-netns-parity"] as const) {
        expect(rustCfgMutated[sliceId]!.hash, `${cfgFile} -> ${sliceId}`).not.toBe(rustExtBase[sliceId]!.hash);
      }
    }
    expect(computeRustSliceHashes(extendedTree({ "tests/fixtures/runtime-capabilities.json": "z" }), { crates: "native/ocx-protocol" })["rust-check"]!.hash).not.toBe(rustExtBase["rust-check"]!.hash);
    // When bun=false (ocx-protocol), src/ edits keep rust-check reusable; when bun=true (ocx-acp), src/ and tsconfig.json invalidate rust-check.
    expect(computeRustSliceHashes(extendedTree({ "src/adapters/codebuddy/mcp-server.ts": "z" }), { crates: "native/ocx-protocol" })["rust-check"]!.hash).toBe(rustExtBase["rust-check"]!.hash);
    const rustBunBase = computeRustSliceHashes(extendedTree(), { crates: "native/ocx-acp", bun: true });
    expect(computeRustSliceHashes(extendedTree({ "src/adapters/codebuddy/mcp-server.ts": "z" }), { crates: "native/ocx-acp", bun: true })["rust-check"]!.hash).not.toBe(rustBunBase["rust-check"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "tsconfig.json": "z" }), { crates: "native/ocx-acp", bun: true })["rust-check"]!.hash).not.toBe(rustBunBase["rust-check"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ ".npmignore": "z" }), { crates: "native/ocx-protocol" })["rust-package"]!.hash).not.toBe(rustExtBase["rust-package"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "src/lib/test-home-guard.ts": "z" }), { crates: "native/ocx-protocol" })["rust-package"]!.hash).not.toBe(rustExtBase["rust-package"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "scripts/test-temp.ts": "z" }), { crates: "native/ocx-protocol" })["rust-package"]!.hash).not.toBe(rustExtBase["rust-package"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "tsconfig.json": "z" }), { crates: "native/ocx-protocol" })["rust-package"]!.hash).not.toBe(rustExtBase["rust-package"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "data/providers/openai.json": "z" }), { crates: "native/ocx-protocol" })["rust-parity"]!.hash).not.toBe(rustExtBase["rust-parity"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "scripts/git-repository-env.ts": "z" }), { crates: "native/ocx-protocol" })["rust-parity"]!.hash).not.toBe(rustExtBase["rust-parity"]!.hash);
    expect(computeRustSliceHashes(extendedTree({ "tsconfig.json": "z" }), { crates: "native/ocx-protocol" })["rust-netns-parity"]!.hash).not.toBe(rustExtBase["rust-netns-parity"]!.hash);
  });

  test("adding or modifying root Cargo.toml or Cargo.lock invalidates every Cargo-running slice", () => {
    const baseCi = computeCiSliceHashes(sampleTree(), { fastLane: false });
    const baseRust = computeRustSliceHashes(sampleTree(), { crates: "native/ocx-host" });

    // Adding a brand-new root Cargo.toml or Cargo.lock (absent from base tree) must invalidate
    // desktop-shell, remote-helper, rust-check, rust-package, rust-parity, and rust-netns-parity.
    for (const rootCargoFile of ["Cargo.toml", "Cargo.lock", "native/Cargo.toml", "native/Cargo.lock"] as const) {
      const withRoot = sampleTree({ [rootCargoFile]: "v1" });
      const addedCi = computeCiSliceHashes(withRoot, { fastLane: false });
      const addedRust = computeRustSliceHashes(withRoot, { crates: "native/ocx-host" });

      expect(addedCi["desktop-shell"]!.hash, `add ${rootCargoFile} -> desktop-shell`).not.toBe(baseCi["desktop-shell"]!.hash);
      expect(addedCi["remote-helper"]!.hash, `add ${rootCargoFile} -> remote-helper`).not.toBe(baseCi["remote-helper"]!.hash);
      expect(addedCi.gates!.hash, `add ${rootCargoFile} -> gates unchanged`).toBe(baseCi.gates!.hash);
      expect(addedCi["docs-site-build"]!.hash, `add ${rootCargoFile} -> docs unchanged`).toBe(baseCi["docs-site-build"]!.hash);
      for (const sliceId of ["rust-check", "rust-package", "rust-parity", "rust-netns-parity"] as const) {
        expect(addedRust[sliceId]!.hash, `add ${rootCargoFile} -> ${sliceId}`).not.toBe(baseRust[sliceId]!.hash);
      }

      // Mutating ONLY that root Cargo file when already present must also change every Cargo slice hash.
      const mutated = sampleTree({ [rootCargoFile]: "v2" });
      const mutatedCi = computeCiSliceHashes(mutated, { fastLane: false });
      const mutatedRust = computeRustSliceHashes(mutated, { crates: "native/ocx-host" });
      expect(mutatedCi["desktop-shell"]!.hash, `edit ${rootCargoFile} -> desktop-shell`).not.toBe(addedCi["desktop-shell"]!.hash);
      expect(mutatedCi["remote-helper"]!.hash, `edit ${rootCargoFile} -> remote-helper`).not.toBe(addedCi["remote-helper"]!.hash);
      for (const sliceId of ["rust-check", "rust-package", "rust-parity", "rust-netns-parity"] as const) {
        expect(mutatedRust[sliceId]!.hash, `edit ${rootCargoFile} -> ${sliceId}`).not.toBe(addedRust[sliceId]!.hash);
      }
    }
  });

  test("guiChanged keeps gates fresh across follow-up commits so dashboard-preview-<sha> is always uploaded", () => {
    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    // When guiChanged=true, gates hash is bound to prHeadSha (and requestedCiSlices excludes gates from reuse).
    const guiA = computeCiSliceHashes(sampleTree(), { fastLane: false, guiChanged: true, prHeadSha: shaA });
    const guiB = computeCiSliceHashes(sampleTree(), { fastLane: false, guiChanged: true, prHeadSha: shaB });
    expect(guiA.gates!.hash).not.toBe(guiB.gates!.hash);

    // When guiChanged=false, gates remains reusable across follow-up commits with identical inputs.
    const nonGuiA = computeCiSliceHashes(sampleTree(), { fastLane: false, guiChanged: false, prHeadSha: shaA });
    const nonGuiB = computeCiSliceHashes(sampleTree(), { fastLane: false, guiChanged: false, prHeadSha: shaB });
    expect(nonGuiA.gates!.hash).toBe(nonGuiB.gates!.hash);

    const counts = { linuxShards: 4, windowsShards: 8, macosShards: 4 };
    const reqWithGui = requestedCiSlices({ CI_SCOPE: "true", FAST_LANE: "false", GUI_CHANGED: "true" }, counts);
    const reqNoGui = requestedCiSlices({ CI_SCOPE: "true", FAST_LANE: "false", GUI_CHANGED: "false" }, counts);
    expect(reqWithGui.requested).not.toContain("gates");
    expect(reqNoGui.requested).toContain("gates");
  });
});

describe("direct-witness planning and fail-closed verification", () => {
  interface MockFixture {
    pr?: Record<string, unknown>;
    runs?: Array<Record<string, unknown>>;
    jobsByKey?: Record<string, Array<Record<string, unknown>>>;
    artifactsByRun?: Record<string, Array<{ id: number; name: string; expired?: boolean; size_in_bytes?: number; zip: Buffer }>>;
    failUrlPattern?: RegExp;
  }

  function makeManifest(runId: string, runAttempt: number, prHeadSha: string, slices: Record<string, { jobName: string; hash: string }>, extra: Record<string, unknown> = {}) {
    const obj = {
      schemaVersion: SCHEMA_VERSION,
      workflow: "ci.yml",
      repository: BASE_CTX.repository,
      repoId: BASE_CTX.baseRepoId,
      prNumber: BASE_CTX.prNumber,
      headRef: BASE_CTX.headRef,
      baseRef: BASE_CTX.baseRef,
      runId,
      runAttempt,
      prHeadSha,
      slices,
      ...extra,
    };
    const text = `${JSON.stringify(obj, null, 2)}\n`;
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    const zip = buildTestZip([{ name: "ci-slice-manifest.json", content: Buffer.from(text, "utf8"), method: 8, dataDescriptor: true }]);
    return { obj, text, sha256, zip };
  }

  function makeClient(fixture: MockFixture) {
    const artifactMap = new Map<number, Buffer>();
    for (const list of Object.values(fixture.artifactsByRun ?? {})) {
      for (const art of list) artifactMap.set(art.id, art.zip);
    }
    return createGitHubClient({
      token: "fixture",
      fetchImpl: async (urlInput: string | URL | Request) => {
        const url = String(urlInput);
        if (fixture.failUrlPattern?.test(url)) return new Response("boom", { status: 500 });
        if (url.includes("/pulls/")) {
          return Response.json(fixture.pr ?? {
            state: "open",
            user: { login: BASE_CTX.prAuthor },
            head: { ref: BASE_CTX.headRef, sha: BASE_CTX.prHeadSha, repo: { id: 999, full_name: BASE_CTX.repository } },
            base: { ref: BASE_CTX.baseRef, repo: { id: 999, full_name: BASE_CTX.repository } },
          });
        }
        if (/\/workflows\/[^/]+\/runs\?/.test(url)) {
          return Response.json({ workflow_runs: fixture.runs ?? [] });
        }
        const singleRun = /\/actions\/runs\/(\d+)$/.exec(url);
        if (singleRun) {
          const found = (fixture.runs ?? []).find(r => String(r.id) === singleRun[1]);
          return found ? Response.json(found) : new Response("not found", { status: 404 });
        }
        const attemptJobs = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(url);
        if (attemptJobs) {
          const key = `${attemptJobs[1]}:a${attemptJobs[2]}`;
          return Response.json({ jobs: fixture.jobsByKey?.[key] ?? [] });
        }
        const latestJobs = /\/actions\/runs\/(\d+)\/jobs\?/.exec(url);
        if (latestJobs) {
          const key = `${latestJobs[1]}:latest`;
          return Response.json({ jobs: fixture.jobsByKey?.[key] ?? [] });
        }
        const runArtifacts = /\/actions\/runs\/(\d+)\/artifacts/.exec(url);
        if (runArtifacts) {
          const list = (fixture.artifactsByRun?.[runArtifacts[1]!] ?? []).map(({ zip: _z, ...meta }) => meta);
          return Response.json({ artifacts: list });
        }
        const dl = /\/actions\/artifacts\/(\d+)\/zip/.exec(url);
        if (dl) {
          const buf = artifactMap.get(Number(dl[1]));
          return buf ? new Response(buf, { status: 200 }) : new Response("not found", { status: 404 });
        }
        return new Response(`unexpected url: ${url}`, { status: 404 });
      },
    });
  }

  const SLICES = {
    gates: { jobName: "gates", hash: "sha256:aaa" },
    "test:1/4": { jobName: "test 1/4", hash: "sha256:111" },
    "test:2/4": { jobName: "test 2/4", hash: "sha256:222" },
  };

  test("reuses and verifies direct green witnesses (including Re-run failed jobs where jobAttempt exceeds manifestAttempt)", async () => {
    const priorSha = "a".repeat(40);
    const priorM = makeManifest("1001", 1, priorSha, SLICES);
    const curM = makeManifest("2002", 1, BASE_CTX.prHeadSha, {
      ...SLICES,
      "test:1/4": { jobName: "test 1/4", hash: "sha256:changed" },
    });

    const client = makeClient({
      runs: [{
        id: 1001,
        event: "pull_request",
        head_branch: BASE_CTX.headRef,
        head_sha: priorSha,
        repository: { id: 999 },
        head_repository: { id: 999 },
        display_title: `ocx-ci-v1 lane=all sha=${priorSha} pr=${BASE_CTX.prNumber}`,
        path: ".github/workflows/ci.yml",
        run_attempt: 2,
      }],
      jobsByKey: {
        "1001:latest": [
          { name: "changes", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "gates", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "test 1/4", status: "completed", conclusion: "failure", run_attempt: 1 },
          // Repaired on attempt 2 via "Re-run failed jobs":
          { name: "test 2/4", status: "completed", conclusion: "success", run_attempt: 2 },
        ],
        "1001:a1": [
          { name: "changes", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "gates", status: "completed", conclusion: "success", run_attempt: 1 },
        ],
        "1001:a2": [
          { name: "test 2/4", status: "completed", conclusion: "success", run_attempt: 2 },
        ],
      },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", size_in_bytes: priorM.zip.length, zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", size_in_bytes: curM.zip.length, zip: curM.zip }],
      },
    });

    const plan = await findReusedSlices({
      client,
      ctx: BASE_CTX,
      currentManifest: curM.obj,
      requestedSliceIds: ["gates", "test:1/4", "test:2/4"],
    });
    expect(Object.keys(plan).sort()).toEqual(["gates", "test:2/4"]);
    expect(plan["test:2/4"]).toMatchObject({ runId: "1001", runAttempt: 1, jobAttempt: 2, jobName: "test 2/4" });

    const verified = await verifyReusePlan({
      client,
      ctx: BASE_CTX,
      reusePlan: plan,
      manifestArtifactName: "ci-slice-manifest-v1-a1",
      manifestSha256: curM.sha256,
    });
    expect(verified).toEqual({ verifiedCount: 2, slices: ["gates", "test:2/4"] });
  });

  test("adversarial: rejects transitive skipped witnesses, failed/cancelled runs, cross-PR spoofing, fork PRs, and forged hashes", async () => {
    const priorSha = "a".repeat(40);
    const priorM = makeManifest("1001", 1, priorSha, SLICES);
    const curM = makeManifest("2002", 1, BASE_CTX.prHeadSha, SLICES);
    const validPlan = {
      gates: { runId: "1001", runAttempt: 1, jobAttempt: 1, jobName: "gates", hash: "sha256:aaa", headSha: priorSha },
    };

    // 1. Transitive skip (conclusion: "skipped") MUST NOT be reused in plan AND MUST FAIL in verify.
    const skippedClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, repository: { id: 999 }, head_repository: { id: 999 }, display_title: "ocx-ci-v1 pr=42", path: ".github/workflows/ci.yml", run_attempt: 1 }],
      jobsByKey: {
        "1001:latest": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }, { name: "gates", status: "completed", conclusion: "skipped", run_attempt: 1 }],
        "1001:a1": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }, { name: "gates", status: "completed", conclusion: "skipped", run_attempt: 1 }],
      },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    expect(await findReusedSlices({ client: skippedClient, ctx: BASE_CTX, currentManifest: curM.obj, requestedSliceIds: ["gates"] })).toEqual({});
    await expect(verifyReusePlan({ client: skippedClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/did not directly succeed/);

    // 2. Cross-PR spoofing (prior run belongs to PR #99, not #42).
    const crossPrClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, repository: { id: 999 }, head_repository: { id: 999 }, display_title: "ocx-ci-v1 pr=99", path: ".github/workflows/ci.yml", run_attempt: 1 }],
      jobsByKey: { "1001:a1": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }, { name: "gates", status: "completed", conclusion: "success", run_attempt: 1 }] },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    await expect(verifyReusePlan({ client: crossPrClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/does not belong to PR #42/);

    // 3. Live PR turns out to be a fork.
    const forkLiveClient = makeClient({
      pr: { state: "open", user: { login: "external" }, head: { ref: "feat", sha: BASE_CTX.prHeadSha, repo: { id: 777, full_name: "external/opencodex" } }, base: { ref: "dev", repo: { id: 999, full_name: BASE_CTX.repository } } },
    });
    await expect(verifyReusePlan({ client: forkLiveClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/external fork/);

    // 4. Forged manifest SHA-256.
    await expect(verifyReusePlan({ client: skippedClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: "f".repeat(64) })).rejects.toThrow(/SHA-256 mismatch/);

    // 5. Self-attempt citation.
    await expect(verifyReusePlan({
      client: skippedClient,
      ctx: BASE_CTX,
      reusePlan: { gates: { runId: "2002", runAttempt: 1, jobAttempt: 1, jobName: "gates", hash: "sha256:aaa", headSha: BASE_CTX.prHeadSha } },
      manifestArtifactName: "ci-slice-manifest-v1-a1",
      manifestSha256: curM.sha256,
    })).rejects.toThrow(/illegally cites current or future attempt/);

    // 6. API error fails CLOSED in verify.
    const apiErrClient = makeClient({ failUrlPattern: /\/actions\/runs\// });
    await expect(verifyReusePlan({ client: apiErrClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/GitHub API 500/);

    // 7. Cross-attempt planner/job desync: attempt 1 ran Stage 2 (gates failed), then "Re-run all jobs"
    //    re-executed `changes` in attempt 2 (Stage 1, where gates passed with affected GUI tests).
    //    Pairing attempt 1's manifest with attempt 2's target job MUST be rejected!
    const desyncClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, repository: { id: 999 }, head_repository: { id: 999 }, display_title: "ocx-ci-v1 pr=42", path: ".github/workflows/ci.yml", run_attempt: 2 }],
      jobsByKey: {
        "1001:a1": [
          { name: "changes", status: "completed", conclusion: "success", run_attempt: 1 },
          { name: "gates", status: "completed", conclusion: "failure", run_attempt: 1 },
        ],
        "1001:a2": [
          { name: "changes", status: "completed", conclusion: "success", run_attempt: 2 },
          { name: "gates", status: "completed", conclusion: "success", run_attempt: 2 },
        ],
      },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    await expect(verifyReusePlan({
      client: desyncClient,
      ctx: BASE_CTX,
      reusePlan: { gates: { runId: "1001", runAttempt: 1, jobAttempt: 2, jobName: "gates", hash: "sha256:aaa", headSha: priorSha } },
      manifestArtifactName: "ci-slice-manifest-v1-a1",
      manifestSha256: curM.sha256,
    })).rejects.toThrow(/re-executed planner/);

    // 8. Live PR carrying ci:no-reuse (added mid-run or before Re-run failed jobs) MUST fail closed.
    const liveNoReuseClient = makeClient({
      pr: {
        state: "open",
        user: { login: BASE_CTX.prAuthor },
        labels: [{ name: "ci:no-reuse" }],
        head: { ref: BASE_CTX.headRef, sha: BASE_CTX.prHeadSha, repo: { id: 999, full_name: BASE_CTX.repository } },
        base: { ref: BASE_CTX.baseRef, repo: { id: 999, full_name: BASE_CTX.repository } },
      },
    });
    await expect(verifyReusePlan({ client: liveNoReuseClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/ci:no-reuse/);

    // 9. Missing priorRun.path or mismatched repository.id MUST fail closed.
    const missingPathClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, repository: { id: 999 }, head_repository: { id: 999 }, display_title: "ocx-ci-v1 pr=42", run_attempt: 1 }],
      jobsByKey: { "1001:a1": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }, { name: "gates", status: "completed", conclusion: "success", run_attempt: 1 }] },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    await expect(verifyReusePlan({ client: missingPathClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/workflow path/);

    // 10. Anchored pr=N$ rejects a spoofed embedded pr=42 before real trailing pr=99.
    const spoofTitleClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, repository: { id: 999 }, head_repository: { id: 999 }, display_title: "fix pr=42 pr=99", path: ".github/workflows/ci.yml", run_attempt: 1 }],
      jobsByKey: { "1001:a1": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }, { name: "gates", status: "completed", conclusion: "success", run_attempt: 1 }] },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    await expect(verifyReusePlan({ client: spoofTitleClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/does not belong to PR #42/);

    // 11. Missing or mismatched priorRun.repository.id MUST fail closed.
    const missingRepoIdClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, head_repository: { id: 999 }, display_title: "ocx-ci-v1 pr=42", path: ".github/workflows/ci.yml", run_attempt: 1 }],
      jobsByKey: { "1001:a1": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }, { name: "gates", status: "completed", conclusion: "success", run_attempt: 1 }] },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    await expect(verifyReusePlan({ client: missingRepoIdClient, ctx: BASE_CTX, reusePlan: validPlan, manifestArtifactName: "ci-slice-manifest-v1-a1", manifestSha256: curM.sha256 })).rejects.toThrow(/repository id/);

    // 12. Target job from mismatched run_attempt (e.g. carried over from attempt 1 when jobAttempt=2) MUST fail closed.
    const wrongAttemptClient = makeClient({
      runs: [{ id: 1001, event: "pull_request", head_branch: BASE_CTX.headRef, head_sha: priorSha, repository: { id: 999 }, head_repository: { id: 999 }, display_title: "ocx-ci-v1 pr=42", path: ".github/workflows/ci.yml", run_attempt: 2 }],
      jobsByKey: {
        "1001:a1": [{ name: "changes", status: "completed", conclusion: "success", run_attempt: 1 }],
        "1001:a2": [{ name: "gates", status: "completed", conclusion: "success", run_attempt: 1 }],
      },
      artifactsByRun: {
        "1001": [{ id: 10, name: "ci-slice-manifest-v1-a1", zip: priorM.zip }],
        "2002": [{ id: 20, name: "ci-slice-manifest-v1-a1", zip: curM.zip }],
      },
    });
    await expect(verifyReusePlan({
      client: wrongAttemptClient,
      ctx: BASE_CTX,
      reusePlan: { gates: { runId: "1001", runAttempt: 1, jobAttempt: 2, jobName: "gates", hash: "sha256:aaa", headSha: priorSha } },
      manifestArtifactName: "ci-slice-manifest-v1-a1",
      manifestSha256: curM.sha256,
    })).rejects.toThrow(/did not directly succeed/);
  });

  test("lookup deadline aborts slow in-flight requests cleanly and fails open to empty reuse", async () => {
    const priorSha = "a".repeat(40);
    const curM = makeManifest("2002", 1, BASE_CTX.prHeadSha, SLICES);
    const runs = Array.from({ length: 10 }, (_, idx) => ({
      id: 1001 + idx,
      event: "pull_request",
      head_branch: BASE_CTX.headRef,
      head_sha: priorSha,
      repository: { id: 999 },
      head_repository: { id: 999 },
      display_title: `ocx-ci-v1 pr=${BASE_CTX.prNumber}`,
      path: ".github/workflows/ci.yml",
      run_attempt: 1,
    }));

    let jobFetches = 0;
    let abortedFetches = 0;
    const slowClient = createGitHubClient({
      token: "fixture",
      timeoutMs: 5_000,
      fetchImpl: async (urlInput: string | URL | Request, init?: RequestInit) => {
        const url = String(urlInput);
        if (/\/workflows\/[^/]+\/runs\?/.test(url)) {
          return Response.json({ workflow_runs: runs });
        }
        jobFetches += 1;
        // Simulate a slow GitHub Actions jobs response that honors AbortSignal.
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 250);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            abortedFetches += 1;
            reject(init.signal?.reason ?? new Error("aborted"));
          }, { once: true });
        });
        return Response.json({ jobs: [] });
      },
    });

    const started = performance.now();
    const plan = await findReusedSlices({
      client: slowClient,
      ctx: BASE_CTX,
      currentManifest: curM.obj,
      requestedSliceIds: ["gates", "test:1/4"],
      budgetMs: 60,
    });
    const elapsedMs = performance.now() - started;

    expect(plan).toEqual({});
    expect(abortedFetches).toBeGreaterThanOrEqual(1);
    expect(jobFetches).toBeLessThan(runs.length);
    expect(elapsedMs).toBeLessThan(220);
  });
});

describe("workflow security invariants for slice reuse and release evidence", () => {
  test("release, windows-full, and service-lifecycle workflows never enable or mention slice reuse", () => {
    for (const file of ["windows-full.yml", "service-lifecycle.yml", "release.yml"]) {
      const text = readFileSync(repoPath(".github", "workflows", file), "utf8");
      expect(text, file).not.toContain("slice-reuse");
      expect(text, file).not.toContain("reuse_plan");
    }
  });

  test("every lidge runs-on expression in ci.yml and rust-crates.yml excludes external forks and Dependabot", () => {
    const check = (expr: string, args: { event?: string; actor?: string; author?: string; fork?: boolean; assoc?: string }) => {
      const fn = new Function(
        "vars", "github", "matrix", "contains", "fromJSON", "startsWith",
        `return (${expr.replace(/^\$\{\{|\}\}$/g, "")});`,
      );
      return fn(
        { LIDGE_RUNNERS: "on" },
        {
          event_name: args.event ?? "pull_request",
          repository: "lidge-jun/opencodex",
          actor: args.actor ?? "lidge-jun",
          event: {
            pull_request: {
              user: { login: args.author ?? "lidge-jun" },
              head: { repo: { full_name: args.fork ? "ext/opencodex" : "lidge-jun/opencodex" } },
              author_association: args.assoc ?? "NONE",
            },
          },
        },
        { os: "ubuntu-latest" },
        (list: string[], item: string) => list.includes(item),
        JSON.parse,
        (s: string, p: string) => String(s).startsWith(p),
      );
    };

    for (const file of ["ci.yml", "rust-crates.yml"]) {
      const wf = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", file), "utf8")) as {
        jobs: Record<string, { "runs-on"?: string }>;
      };
      for (const [name, job] of Object.entries(wf.jobs)) {
        if (!job["runs-on"]?.includes("lidge")) continue;
        expect(check(job["runs-on"], { fork: true, assoc: "NONE" }), `${file}/${name} ext fork`).toBe("ubuntu-latest");
        expect(check(job["runs-on"], { actor: "dependabot[bot]", fork: false }), `${file}/${name} dependabot actor`).toBe("ubuntu-latest");
        expect(check(job["runs-on"], { author: "dependabot[bot]", fork: false }), `${file}/${name} dependabot author`).toBe("ubuntu-latest");
        expect(check(job["runs-on"], { author: "dependabot-preview[bot]", fork: false }), `${file}/${name} dependabot-preview`).toBe("ubuntu-latest");
        expect(check(job["runs-on"], { actor: "renovate[bot]", fork: false }), `${file}/${name} renovate actor`).toBe("ubuntu-latest");
        expect(check(job["runs-on"], { author: "renovate[bot]", fork: false }), `${file}/${name} renovate author`).toBe("ubuntu-latest");
        expect(check(job["runs-on"], { fork: false }), `${file}/${name} trusted same-repo`).toEqual(["self-hosted", "linux", "x64", "lidge"]);
      }
    }
  });

  test("test, platform-windows, and platform-macos matrices always expand to hardcoded full shards on workflow_dispatch and schedule", () => {
    const ci = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
      jobs: Record<string, { strategy?: { matrix?: { shard?: string } } }>;
    };
    const evalMatrix = (expr: string, eventName: string, outputVal: string) =>
      new Function("github", "needs", "fromJSON", `return (${expr.replace(/^\$\{\{|\}\}$/g, "")});`)(
        { event_name: eventName },
        { changes: { outputs: { test_shards: outputVal, windows_shards: outputVal, macos_shards: outputVal } } },
        JSON.parse,
      );

    for (const [jobId, expected] of [
      ["test", [1, 2, 3, 4]],
      ["platform-windows", [1, 2, 3, 4, 5, 6, 7, 8]],
      ["platform-macos", [1, 2, 3, 4]],
    ] as const) {
      const expr = String(ci.jobs[jobId]!.strategy!.matrix!.shard);
      // Even if a broken output were injected on workflow_dispatch or schedule, hardcoded fallback wins.
      expect(evalMatrix(expr, "workflow_dispatch", "[1]"), `${jobId} dispatch`).toEqual([...expected]);
      expect(evalMatrix(expr, "schedule", "[1]"), `${jobId} schedule`).toEqual([...expected]);
      expect(evalMatrix(expr, "pull_request", "[2,4]"), `${jobId} PR filtered`).toEqual([2, 4]);
      expect(evalMatrix(expr, "pull_request", ""), `${jobId} PR empty fail-open`).toEqual([...expected]);
    }
  });

  test("run-bun-test-batches.sh excludes the exact 9 repo-wide tests/ guards in general scope while static runs them", () => {
    const batches = readFileSync(repoPath("scripts", "ci", "run-bun-test-batches.sh"), "utf8");
    const ciText = readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8");
    const rustText = readFileSync(repoPath(".github", "workflows", "rust-crates.yml"), "utf8");
    expect(REPO_WIDE_TESTS_SCANNERS.length).toBe(9);
    for (const guard of REPO_WIDE_TESTS_SCANNERS) {
      expect(batches, guard).toContain(guard);
      expect(ciText, guard).toContain(`./${guard}`);
    }
    // Manifest upload must be fail-open in both workflows (continue-on-error + reuse_final).
    for (const [name, text] of [["ci.yml", ciText], ["rust-crates.yml", rustText]] as const) {
      expect(text, name).toContain("id: upload_manifest");
      expect(text, name).toContain("continue-on-error: true");
      expect(text, name).toContain("id: reuse_final");
    }
    expect(rustText).toContain("pull-request-labels.sh --unchanged-no-reuse");

    // Actually execute each workflow's `reuse_final` shell step when manifest upload fails,
    // proving fail-open fallback resets reuse_allowed=false, reuse_plan={}, run_*=true, and full shards.
    if (process.platform !== "win32") {
      for (const wfFile of ["ci.yml", "rust-crates.yml"] as const) {
        const parsed = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", wfFile), "utf8")) as {
          jobs: { changes: { steps: Array<{ id?: string; run?: string }> } };
        };
        const step = parsed.jobs.changes.steps.find(s => s.id === "reuse_final");
        expect(step?.run, `${wfFile} reuse_final step`).toBeTruthy();
        const dir = mkdtempSync(join(tmpdir(), "ocx-reuse-final-"));
        try {
          const outFile = join(dir, "github_output");
          writeFileSync(outFile, "");
          const res = spawnSync("bash", ["-c", step!.run!], {
            encoding: "utf8",
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              GITHUB_OUTPUT: outFile,
              MANIFEST_READY: "true",
              UPLOAD_OUTCOME: "failure",
              REUSE_ALLOWED: "true",
              MANIFEST_ARTIFACT_NAME: "ci-slice-manifest-v1-a1",
              MANIFEST_SHA256: "a".repeat(64),
              REUSE_PLAN: '{"gates":{"runId":"1"}}',
              RUN_STATIC: "false",
              RUN_GATES: "false",
              RUN_TEST: "false",
              RUN_TEST_CHANGED: "false",
              RUN_DOCKER_SMOKE: "false",
              RUN_KEYRING_SMOKE: "false",
              RUN_NPM_GLOBAL_SMOKE: "false",
              RUN_DOCS_SITE_BUILD: "false",
              RUN_DESKTOP_SHELL: "false",
              RUN_SETUP_ACTION: "false",
              RUN_REMOTE_HELPER: "false",
              RUN_PLATFORM_WINDOWS: "false",
              RUN_PLATFORM_MACOS: "false",
              TEST_SHARDS: "[1]",
              WINDOWS_SHARDS: "[1]",
              MACOS_SHARDS: "[1]",
              RUN_CHECK: "false",
              RUN_PACKAGE: "false",
              RUN_PARITY: "false",
              RUN_NETNS_PARITY: "false",
            },
          });
          expect(res.status, `${wfFile} reuse_final exit`).toBe(0);
          const out = readFileSync(outFile, "utf8");
          expect(out, `${wfFile} reuse_allowed`).toContain("reuse_allowed=false\n");
          expect(out, `${wfFile} reuse_plan`).toContain("reuse_plan={}\n");
          expect(out, `${wfFile} manifest_sha256`).toContain("manifest_sha256=\n");
          if (wfFile === "ci.yml") {
            expect(out).toContain("run_gates=true\n");
            expect(out).toContain("test_shards=[1,2,3,4]\n");
            expect(out).toContain("windows_shards=[1,2,3,4,5,6,7,8]\n");
            expect(out).toContain("macos_shards=[1,2,3,4]\n");
          } else {
            expect(out).toContain("run_check=true\n");
            expect(out).toContain("run_netns_parity=true\n");
          }
        } finally {
          removeTreeWithRetry(dir);
        }
      }
    }
  });

  test.skipIf(process.platform === "win32" || !Bun.which("jq"))("assert-requested-jobs.sh rejects reuse on workflow_dispatch and requires Windows on Windows-sensitive ci:train", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-assert-reuse-"));
    try {
      const ci = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
        jobs: { ci: { needs: string[] } };
      };
      const allSuccess = Object.fromEntries(ci.jobs.ci.needs.map(j => [j, { result: "success" }]));
      const envBase = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        RESULTS: JSON.stringify({ ...allSuccess, "test-changed": { result: "skipped" }, "macos-control": { result: "skipped" }, "platform-windows": { result: "skipped" } }),
        CHANGES_CI: "true",
        CHANGES_FAST: "false",
        CHANGES_PACKAGING: "true",
        CHANGES_DOCS: "true",
        CHANGES_SETUP_ACTION: "true",
        CHANGES_REMOTE_HELPER: "true",
        CHANGES_DOCKER: "true",
        CHANGES_KEYRING: "true",
        CHANGES_NATIVE: "true",
        CHANGES_DESKTOP: "true",
        CHANGES_WINDOWS: "true",
      };

      // 1. Non-empty REUSE_PLAN on workflow_dispatch MUST fail closed.
      const dispatchReuse = spawnSync("bash", [repoPath("scripts", "ci", "assert-requested-jobs.sh")], {
        cwd: repoPath(),
        encoding: "utf8",
        env: {
          ...envBase,
          EVENT_NAME: "workflow_dispatch",
          LANE: "release-gates",
          REUSE_ALLOWED: "true",
          REUSE_PLAN: JSON.stringify({ gates: { runId: "1", runAttempt: 1, jobName: "gates", hash: "sha256:x" } }),
        },
      });
      expect(dispatchReuse.status).toBe(1);
      expect(dispatchReuse.stdout + dispatchReuse.stderr).toContain("reuse is forbidden");

      // 2. Stage 2 ci:train + Windows-sensitive diff with skipped platform-windows (no reuse) MUST fail closed.
      const fakeBin = join(dir, "bin");
      writeFileSync(join(dir, "jobs.json"), JSON.stringify({
        jobs: [
          { name: "test 1/4", conclusion: "success" },
          { name: "test 2/4", conclusion: "success" },
          { name: "test 3/4", conclusion: "success" },
          { name: "test 4/4", conclusion: "success" },
        ],
      }));
      const ghStub = join(dir, "gh");
      writeFileSync(ghStub, '#!/usr/bin/env bash\njq -r "$5" "$FIXTURE_JOBS"\n', { mode: 0o755 });
      const prResults = Object.fromEntries(ci.jobs.ci.needs.map(j => [
        j,
        { result: ["changes", "static", "test", "gates", "docker-smoke", "keyring-smoke", "npm-global-smoke", "docs-site-build", "desktop-shell", "setup-action", "remote-helper"].includes(j) ? "success" : "skipped" },
      ]));
      const trainMissingWindows = spawnSync("bash", [repoPath("scripts", "ci", "assert-requested-jobs.sh")], {
        cwd: repoPath(),
        encoding: "utf8",
        env: {
          ...envBase,
          PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          FIXTURE_JOBS: join(dir, "jobs.json"),
          GITHUB_REPOSITORY: "lidge-jun/opencodex",
          GITHUB_RUN_ID: "2002",
          GH_TOKEN: "fixture",
          EVENT_NAME: "pull_request",
          LANE: "",
          WANT_TRAIN: "true",
          WANT_WINDOWS: "false",
          WANT_MACOS: "false",
          REUSE_ALLOWED: "false",
          REUSE_PLAN: "{}",
          RESULTS: JSON.stringify(prResults),
        },
      });
      expect(trainMissingWindows.status).toBe(1);
      expect(trainMissingWindows.stdout + trainMissingWindows.stderr).toContain("platform-windows was requested by pull_request but reported 'skipped'");

      // 3. Dropped Linux shard (only 3 of 4 shards succeeded, no reuse) MUST fail closed.
      writeFileSync(join(dir, "jobs-missing.json"), JSON.stringify({
        jobs: [
          { name: "test 1/4", conclusion: "success" },
          { name: "test 2/4", conclusion: "success" },
          { name: "test 4/4", conclusion: "success" },
        ],
      }));
      const missingShard = spawnSync("bash", [repoPath("scripts", "ci", "assert-requested-jobs.sh")], {
        cwd: repoPath(),
        encoding: "utf8",
        env: {
          ...envBase,
          PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          FIXTURE_JOBS: join(dir, "jobs-missing.json"),
          GITHUB_REPOSITORY: "lidge-jun/opencodex",
          GITHUB_RUN_ID: "2002",
          GH_TOKEN: "fixture",
          EVENT_NAME: "pull_request",
          LANE: "",
          CHANGES_WINDOWS: "false",
          WANT_TRAIN: "true",
          WANT_WINDOWS: "false",
          WANT_MACOS: "false",
          REUSE_ALLOWED: "false",
          REUSE_PLAN: "{}",
          RESULTS: JSON.stringify(prResults),
        },
      });
      expect(missingShard.status).toBe(1);
      expect(missingShard.stdout + missingShard.stderr).toContain("test 3/4 did not report success");
      void fakeBin;
    } finally {
      removeTreeWithRetry(dir);
    }
  });
});
