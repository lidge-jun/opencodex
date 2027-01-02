import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const repoRoot = dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));



export function runScript(codexHome: string, script: string): { stdout: string; stderr: string; status: number } {
  mkdirSync(join(codexHome, "ocx-home"), { recursive: true });
  const result = spawnSync(process.execPath, ["--eval", script], {
    cwd: repoRoot,
    // OPENCODEX_HOME too: adoption and injection take the config mutation lock in that home.
    env: { ...process.env, CODEX_HOME: codexHome, OPENCODEX_HOME: join(codexHome, "ocx-home") },
    encoding: "utf8",
    timeout: SPAWN_BUDGET_MS - 5_000,
  });
  return { stdout: result.stdout?.trim() ?? "", stderr: result.stderr?.trim() ?? "", status: result.status ?? 1 };
}



async function assertDisconnectPreviewAndRemovalUseJournalOwnershipAfterCodex() {
    let testDir: string;
    testDir = mkdtempSync(join(tmpdir(), "ocx-journal-"));
    writeFileSync(join(testDir, "config.toml"), "# original config\nmodel_provider = \"openai\"\n", "utf8");
    try {
    const r = runScript(testDir, `
      const { writeJournal, markJournalInjectedState } = require("./src/codex/journal");
      const { previewRemovedCodexConfig, removeCodexConfig } = require("./src/codex/inject/remove");
      const { transformManagedAgyTaskMcpServer } = require("./src/agy-delegation/subagent-bridge");
      const fs = require("fs");
      const file = require("path").join(process.env.CODEX_HOME, "config.toml");
      writeJournal();
      const injected = transformManagedAgyTaskMcpServer(fs.readFileSync(file, "utf8"), true);
      markJournalInjectedState(injected, null, { injectedAgyTaskMcp: true });
      markJournalInjectedState(transformManagedAgyTaskMcpServer(injected, false), null, { injectedAgyTaskMcp: false });
      const current = injected.replace(/^#.*$/gm, "") + '\\n[mcp_servers.other]\\ncommand = "keep"\\n';
      fs.writeFileSync(file, current);
      const preview = previewRemovedCodexConfig(current, "stand-down-remove").content;
      const result = removeCodexConfig({ historyDisposition: "stand-down-remove" });
      console.log(JSON.stringify({ preview, ok: result.success, saved: fs.readFileSync(file, "utf8") }));
    `);
    expect(r.status).toBe(0);
    const { preview, ok, saved } = JSON.parse(r.stdout);
    expect(ok).toBe(true);
    expect(preview).not.toContain("opencodex_agy_task");
    expect(preview).toContain('[mcp_servers.other]');
    expect(saved).toBe(preview);
    } finally {
    removeTreeWithRetry(testDir);
  }
  }

async function assertReinjectionAndRestorePreserveAReplacementForTheManaged() {
    let testDir: string;
    testDir = mkdtempSync(join(tmpdir(), "ocx-journal-"));
    writeFileSync(join(testDir, "config.toml"), "# original config\nmodel_provider = \"openai\"\n", "utf8");
    try {
    const r = runScript(testDir, `
      const fs = require("node:fs");
      const { CODEX_CONFIG_PATH } = require("./src/codex/paths");
      const { injectCodexConfig } = require("./src/codex/inject");
      const { restoreJournalState } = require("./src/codex/journal");
      (async () => {
        const config = { port: 10100, providers: {}, defaultProvider: "openai", agyDelegation: { enabled: true } };
        const first = await injectCodexConfig(10100, config, { catalogPath: null });
        const afterFirst = fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
        const disabled = await injectCodexConfig(10100, { ...config, agyDelegation: { enabled: false } }, { catalogPath: null });
        const afterDisabled = fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
        fs.appendFileSync(CODEX_CONFIG_PATH, '\\n[mcp_servers.opencodex_agy_task]\\ncommand = "my-server"\\n');
        const reinjected = await injectCodexConfig(10100, config, { catalogPath: null });
        const afterInjection = fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
        const restored = restoreJournalState({ preserveConfigEdits: true });
        console.log(JSON.stringify({ first, afterFirst, disabled, afterDisabled, reinjected, afterInjection, restored, afterRestore: fs.readFileSync(CODEX_CONFIG_PATH, "utf8") }));
      })();
    `);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.first.success).toBe(true);
    expect(out.afterFirst).toContain("[mcp_servers.opencodex_agy_task]");
    expect(out.disabled.success).toBe(true);
    expect(out.afterDisabled).not.toContain("[mcp_servers.opencodex_agy_task]");
    expect(out.reinjected.success).toBe(true);
    expect(out.afterInjection).toContain('command = "my-server"');
    expect(out.restored.complete).toBe(true);
    expect(out.afterRestore).toContain('command = "my-server"');
    } finally {
    removeTreeWithRetry(testDir);
  }
  }

export async function verifyJournalOwnershipProtectsEditedMCPServers() {
    await assertDisconnectPreviewAndRemovalUseJournalOwnershipAfterCodex();
    await assertReinjectionAndRestorePreserveAReplacementForTheManaged();
}
