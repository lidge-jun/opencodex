import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCompatibilityVersionManifest } from "../../scripts/generate-compatibility-version";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { hashManifest, parseEmbeddedManifest } from "../../src/routing/compatibility/version";

test("compatibility manifests reject invalid packaged content", () => {
  expect(parseEmbeddedManifest(null)).toBeNull();
  expect(parseEmbeddedManifest({ schemaVersion: 1, files: [] })).toBeNull();
});

test("compiled executable preserves compatibility identity and bypasses package-tree observation", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-compiled-identity-"));
  try {
    const manifest = buildCompatibilityVersionManifest(repoRoot());
    const parsed = parseEmbeddedManifest(manifest);
    expect(parsed).not.toBeNull();
    const expected = hashManifest(parsed);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    const entry = join(root, "probe.ts");
    const outfile = join(root, process.platform === "win32" ? "probe.exe" : "probe");
    writeFileSync(entry, `import { readOpenCodexCompatibilityVersion } from ${JSON.stringify(repoPath("src", "routing", "compatibility", "version.ts"))};\nimport { createRuntimePackageTreeIntegrityGuard } from ${JSON.stringify(repoPath("src", "lib", "package-tree-integrity.ts"))};\nconst guard = createRuntimePackageTreeIntegrityGuard("npm", () => { throw new Error("standalone must not observe a package tree"); });\nconsole.log(JSON.stringify({ version: readOpenCodexCompatibilityVersion(), status: guard.status() }));\n`);
    const result = await Bun.build({ entrypoints: [entry], target: "bun", files: { [repoPath("src", "generated", "compatibility-embedded.gen.ts")]: `export const EMBEDDED_COMPATIBILITY_MANIFEST = ${JSON.stringify(manifest)};\n` }, compile: { outfile } });
    expect(result.success).toBe(true);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const run = Bun.spawnSync([outfile], { cwd: elsewhere, timeout: 10000 });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual({ version: expected, status: { ok: true } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120000);
