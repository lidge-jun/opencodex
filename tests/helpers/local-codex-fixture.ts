import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import type { OcxConfig } from "../../src/types";

const tempRoots: string[] = [];

export function makeTempDir(prefix: string): string {
const dir = mkdtempSync(join(tmpdir(), prefix));
tempRoots.push(dir);
return dir;
}

export function isRunningProcess(pid: number): boolean {
try {
  if (process.platform === "linux") {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  }
  process.kill(pid, 0);
  return true;
} catch (error) {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ESRCH") return false;
  throw error;
}
}

export function makeConfig(workspace: string): OcxConfig {
return {
  ...getDefaultConfig(),
  defaultProvider: "openai",
  providers: {
    openai: {
      adapter: "openai-responses",
      authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      models: ["gpt-6-luna", "gpt-6.1-sol"],
    },
    "antigravity-acp": {
      adapter: "agy-acp",
      baseUrl: "https://antigravity.google/docs/cli/acp",
      models: ["gemini-4-neon", "gemini-3.8-flash"],
    },
  },
  agyDelegation: {
    enabled: true,
    allowedWorkspaces: [workspace],
    executionMode: "default",
  },
  taskDelegationCombos: {
    default: {
      gptTargets: [{ provider: "openai", model: "gpt-6.1-sol", reasoningEffort: "medium" }],
      agyTargets: [
        { model: "gemini-3.8-flash", reasoningEfforts: ["low", "medium", "high"], costTier: "low" },
        { model: "gemini-4-neon", reasoningEfforts: ["medium", "high"], costTier: "high" },
      ],
    },
  },
};
}

export function fixture(script: string, missingExecutable = false) {
  const root = makeTempDir("ocx-local-gpt-");
  const workspace = join(root, "workspace");
  const configDir = join(root, "config");
  mkdirSync(workspace);
  mkdirSync(configDir);
  const stub = join(root, "codex.js");
  writeFileSync(stub, script);
  const config = makeConfig(workspace);
  config.agyDelegation!.executionMode = "accept-edits";
  const combo = config.taskDelegationCombos!.default!;
  combo.gptTargets.push({ provider: "openai", model: "gpt-6-luna" });
  const codexCommand = [missingExecutable ? join(root, "missing.exe") : process.execPath, stub] as const;
  const run = async (signal?: AbortSignal, timeoutMs?: number, home = configDir) => {
    const previous = {
      home: process.env.OPENCODEX_HOME,
      active: process.env.OCX_AGY_DELEGATION_ACTIVE,
      depth: process.env.OCX_AGY_DELEGATION_DEPTH,
    };
    process.env.OPENCODEX_HOME = home;
    delete process.env.OCX_AGY_DELEGATION_ACTIVE;
    delete process.env.OCX_AGY_DELEGATION_DEPTH;
    try {
      return await runTaskDelegationCombo(
        { task: "edit", workspace, mode: "accept-edits", timeoutMs },
        { config, configDir, signal },
        {
          codexCommand,
          quotaDeps: { isDestinationQuotaExhausted: () => false, readQuotaSignal: () => ({ tier: "healthy" }) },
          resolveJevDecision: async () => { throw new Error("unexpected JEV"); },
        },
      );
    } finally {
      if (previous.home === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous.home;
      if (previous.active === undefined) delete process.env.OCX_AGY_DELEGATION_ACTIVE;
      else process.env.OCX_AGY_DELEGATION_ACTIVE = previous.active;
      if (previous.depth === undefined) delete process.env.OCX_AGY_DELEGATION_DEPTH;
      else process.env.OCX_AGY_DELEGATION_DEPTH = previous.depth;
    }
  };
  return { run, workspace, stub, config };
}

export const refusal = 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "429" } }));';

export function restoreFixture() {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
}
