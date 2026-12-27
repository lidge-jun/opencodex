import { expect, test } from "bun:test";
import { buildCompatibilityVersionManifest } from "../../scripts/generate-compatibility-version";
import { repoRoot } from "../helpers/repo-root";

test("provider data ships in the npm tarball and contributes to implementation identity", () => {
  const packed = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: repoRoot() });
  expect(packed.exitCode).toBe(0);
  const paths = JSON.parse(packed.stdout.toString())[0].files.map(file => file.path);
  const manifest = buildCompatibilityVersionManifest(repoRoot()).files.map(file => file.path);
  for (const name of ["registry.v1.json", "registry.schema.json", "capability-map.json"]) {
    expect(paths).toContain("data/providers/" + name);
    expect(manifest).toContain("data/providers/" + name);
  }
}, 30000);
