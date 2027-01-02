import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";

interface HostManifest {
  features?: Record<string, string[]>;
  bin?: Array<{ name?: string; path?: string; "required-features"?: string[] }>;
}

describe("engine-replay shipping release guard (P14-51)", () => {
  test("ocx-host Cargo.toml isolates engine-replay behind non-default feature flags", () => {
    const manifest = Bun.TOML.parse(
      readFileSync(repoPath("native", "ocx-host", "Cargo.toml"), "utf8"),
    ) as HostManifest;
    const defaultFeatures = manifest.features?.default ?? [];
    const replayFeatures = manifest.features?.["engine-replay"] ?? [];

    expect(defaultFeatures).toContain("live-server");
    expect(defaultFeatures).not.toContain("engine-replay");
    expect(replayFeatures).toEqual([]);

    const hostBin = manifest.bin?.find(entry => entry.name === "ocx-host");
    const replayBin = manifest.bin?.find(entry => entry.name === "engine_replay");
    expect(hostBin?.["required-features"]).toEqual(["live-server"]);
    expect(replayBin?.["required-features"]).toEqual(["engine-replay"]);
  });

  test("shipping release workflows and build scripts never enable engine-replay", () => {
    const workflowDir = repoPath(".github", "workflows");
    const releaseWorkflows = readdirSync(workflowDir)
      .filter(name => /^release.*\.ya?ml$/i.test(name))
      .map(name => join(workflowDir, name));

    const releaseFiles = [
      ...releaseWorkflows,
      repoPath("package.json"),
      repoPath("scripts", "release.ts"),
      repoPath("scripts", "build-standalone.ts"),
      repoPath("desktop", "scripts", "prepare-sidecar.ts"),
    ].filter(file => existsSync(file));

    expect(releaseFiles.length).toBeGreaterThan(0);
    for (const file of releaseFiles) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/--features\s+["']?[^"'\n]*engine-replay/);
      expect(text, file).not.toMatch(/--bin\s+["']?engine_replay/);
      expect(text, file).not.toMatch(/ocx-host[^\n]*--all-features/);
    }
  });
});
