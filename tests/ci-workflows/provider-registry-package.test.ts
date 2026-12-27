import { expect, test } from "bun:test";
import { buildCompatibilityVersionManifest } from "../../scripts/generate-compatibility-version";
import { repoRoot } from "../helpers/repo-root";

type PackReport = { files: { path: string }[] };

function packedPaths(report: PackReport[] | Record<string, PackReport>) {
  const entries = Array.isArray(report) ? report : Object.values(report);
  return entries[0].files.map(file => file.path);
}

test("array and package-keyed npm inventories expose the same files", () => {
  const entry = { files: [{ path: "data/providers/registry.v1.json" }] };
  expect(packedPaths({ "@bitkyc08/opencodex": entry })).toEqual(packedPaths([entry]));
});

test("provider data ships in the npm tarball and contributes to implementation identity", () => {
  const packed = Bun.spawnSync(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: repoRoot() });
  expect(packed.exitCode).toBe(0);
  const paths = packedPaths(JSON.parse(packed.stdout.toString()));
  const manifest = buildCompatibilityVersionManifest(repoRoot()).files.map(file => file.path);
  for (const name of ["registry.v1.json", "registry.schema.json", "capability-map.json"]) {
    expect(paths).toContain("data/providers/" + name);
    expect(manifest).toContain("data/providers/" + name);
  }
}, 30000);
