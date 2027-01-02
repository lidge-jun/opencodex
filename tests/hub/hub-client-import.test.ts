import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverClientHubCandidates } from "../../src/hub/client-discovery";
import {
  importClientHubItems,
  previewClientHubImport,
  redactHubItemForDisplay,
} from "../../src/hub/import";
import { hubSecretsPathForHome, readHubSecretsFile } from "../../src/hub/secrets";
import { getHubItemByKindAndName } from "../../src/hub/store";
import { ocxDbPathForHome, openOcxDb } from "../../src/state/db/open";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hub non-mutating client import", () => {
  test("discovers MCP/skill/prompt items with 0-byte client diff and redacts secrets to names-only", () => {
    const clientHome = makeTempDir("ocx-hub-client-home-");
    const ocxHome = makeTempDir("ocx-hub-ocx-home-");
    const plantedEnvSecret = "planted_env_secret_fixture_9f8e7d6c5b4a";
    const plantedHeaderSecret = "planted_header_secret_fixture_1a2b3c4d";

    const claudeJsonPath = join(clientHome, ".claude.json");
    const claudeSkillDir = join(clientHome, ".claude", "skills", "code-review");
    const claudeSkillFile = join(claudeSkillDir, "SKILL.md");
    const claudePromptFile = join(clientHome, ".claude", "CLAUDE.md");
    const codexDir = join(clientHome, ".codex");
    const codexTomlPath = join(codexDir, "config.toml");

    mkdirSync(claudeSkillDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const claudeJsonContent = JSON.stringify({
      mcpServers: {
        github: {
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_TOKEN: plantedEnvSecret, EMPTY_KEY: "" },
        },
      },
    }, null, 2);
    const skillContent = "---\ndescription: Review diffs safely\n---\n# Code Review\nCheck invariants.\n";
    const promptContent = "# Workspace Rules\nPrefer concise tests.\n";
    const codexTomlContent = [
      "[mcp_servers.remote_docs]",
      'url = "https://docs.example.com/mcp"',
      "[mcp_servers.remote_docs.http_headers]",
      `Authorization = "${plantedHeaderSecret}"`,
      "",
    ].join("\n");

    writeFileSync(claudeJsonPath, claudeJsonContent);
    writeFileSync(claudeSkillFile, skillContent);
    writeFileSync(claudePromptFile, promptContent);
    writeFileSync(codexTomlPath, codexTomlContent);

    const trackedFiles = [claudeJsonPath, claudeSkillFile, claudePromptFile, codexTomlPath];
    const beforeHashes = Object.fromEntries(trackedFiles.map(file => [file, sha256File(file)]));

    const candidates = discoverClientHubCandidates({
      homeDir: clientHome,
      clientIds: ["claude", "codex"],
    });
    expect(candidates.map(c => `${c.kind}/${c.name}`).sort()).toEqual([
      "mcp/github",
      "mcp/remote_docs",
      "prompt/claude-md",
      "skill/code-review",
    ]);

    const handle = openOcxDb({ path: ocxDbPathForHome(ocxHome) });
    try {
      const dryRun = importClientHubItems(handle, ocxHome, { candidates, dryRun: true });
      expect(dryRun.dryRun).toBe(true);
      expect(dryRun.imported).toHaveLength(0);
      expect(dryRun.preview.newCount).toBe(4);
      const dryRunSerialized = JSON.stringify(dryRun);
      expect(dryRunSerialized).not.toContain(plantedEnvSecret);
      expect(dryRunSerialized).not.toContain(plantedHeaderSecret);
      expect(dryRunSerialized).toContain("GITHUB_TOKEN");
      expect(dryRunSerialized).toContain("Authorization");

      const committed = importClientHubItems(handle, ocxHome, { candidates, dryRun: false });
      expect(committed.dryRun).toBe(false);
      expect(committed.imported).toHaveLength(4);
      expect(committed.collisions).toHaveLength(0);

      const resultSerialized = JSON.stringify(committed);
      expect(resultSerialized).not.toContain(plantedEnvSecret);
      expect(resultSerialized).not.toContain(plantedHeaderSecret);

      const githubItem = getHubItemByKindAndName(handle, "mcp", "github")!;
      expect(githubItem.enabled).toBe(false);
      expect(githubItem.secretRefs).toHaveLength(1);
      const githubView = redactHubItemForDisplay(githubItem);
      expect(githubView.secretEnvKeys).toEqual(["EMPTY_KEY", "GITHUB_TOKEN"]);
      expect(JSON.stringify(githubView)).not.toContain(plantedEnvSecret);
      expect(JSON.stringify(githubView)).not.toContain("hubsec_");

      const remoteItem = getHubItemByKindAndName(handle, "mcp", "remote_docs")!;
      expect(remoteItem.secretRefs).toHaveLength(1);
      const remoteView = redactHubItemForDisplay(remoteItem);
      expect(remoteView.secretHeaderKeys).toEqual(["Authorization"]);
      expect(JSON.stringify(remoteView)).not.toContain(plantedHeaderSecret);

      const secretsDoc = readHubSecretsFile(ocxHome);
      expect(Object.values(secretsDoc.entries).map(e => e.value).sort()).toEqual(
        [plantedHeaderSecret, plantedEnvSecret].sort(),
      );
      expect(readFileSync(hubSecretsPathForHome(ocxHome), "utf8")).toContain(plantedEnvSecret);

      const rawDbBytes = readFileSync(ocxDbPathForHome(ocxHome)).toString("utf8");
      expect(rawDbBytes).not.toContain(plantedEnvSecret);
      expect(rawDbBytes).not.toContain(plantedHeaderSecret);
    } finally {
      handle.close();
    }

    // 0-byte client diff verification across every source file.
    for (const file of trackedFiles) {
      expect(sha256File(file)).toBe(beforeHashes[file]);
    }
  });

  test("surfaces name collisions with redacted diff preview and enforces skip/overwrite/error policies", () => {
    const ocxHome = makeTempDir("ocx-hub-collision-");
    const secretA = "planted_existing_secret_alpha_1234";
    const secretB = "planted_incoming_secret_beta_5678";
    const handle = openOcxDb({ path: ocxDbPathForHome(ocxHome) });
    try {
      importClientHubItems(handle, ocxHome, {
        candidates: [{
          kind: "mcp",
          name: "search",
          spec: { transport: "stdio", command: "uvx", args: ["mcp-search", "--v1"] },
          envSecrets: { SEARCH_KEY: secretA },
        }],
      });

      const incoming = [{
        kind: "mcp",
        name: "search",
        spec: { transport: "stdio", command: "uvx", args: ["mcp-search", "--v2"] },
        envSecrets: { SEARCH_KEY: secretB, EXTRA_KEY: "extra_secret_val_999" },
      }];

      const preview = previewClientHubImport(handle, incoming);
      expect(preview.collisionCount).toBe(1);
      expect(preview.entries[0]!.status).toBe("collision");
      expect(preview.entries[0]!.collision).toBe(true);
      expect(preview.entries[0]!.diff.map(d => d.field).sort()).toEqual(["args", "envKeys"]);
      const previewJson = JSON.stringify(preview);
      expect(previewJson).not.toContain(secretA);
      expect(previewJson).not.toContain(secretB);
      expect(previewJson).not.toContain("extra_secret_val_999");

      const skipped = importClientHubItems(handle, ocxHome, { candidates: incoming, onCollision: "skip" });
      expect(skipped.skipped).toHaveLength(1);
      expect(skipped.updated).toHaveLength(0);

      expect(() => importClientHubItems(handle, ocxHome, { candidates: incoming, onCollision: "error" }))
        .toThrow("name collision");

      const overwritten = importClientHubItems(handle, ocxHome, { candidates: incoming, onCollision: "overwrite" });
      expect(overwritten.updated).toHaveLength(1);
      expect(overwritten.updated[0]!.revision).toBe(2);
      expect(overwritten.updated[0]!.secretEnvKeys).toEqual(["EXTRA_KEY", "SEARCH_KEY"]);

      // Old secretA must be pruned after overwrite commits.
      const secretsText = readFileSync(hubSecretsPathForHome(ocxHome), "utf8");
      expect(secretsText).not.toContain(secretA);
      expect(secretsText).toContain(secretB);
    } finally {
      handle.close();
    }
  });
});
