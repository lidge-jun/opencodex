import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigDir } from "../config/paths";
import { selfLaunchArgv } from "../lib/self-launch-argv";
import { isBunTestFileProcess } from "../lib/test-home-guard";
import { codexAdvisorPaths } from "./codex-mcp-config";
import type { AdvisorMcpClientId } from "./settings";

export const ADVISOR_MCP_SERVER_NAME = "opencodex-advisor";
const ADVISOR_MCP_TIMEOUT_MS = 900_000;
const CLINE_ADVISOR_MCP_TIMEOUT_SECONDS = 900;
const LONG_MCP_CONSULT_WAIT_MS = "240000";

export interface AdvisorMcpSyncOptions {
  homeDir?: string;
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  isStandaloneExecutable?: boolean;
  execPath?: string;
  sourceEntrypoint?: string;
}

export interface ResolvedClientPaths {
  rootDir: string;
  mcpConfigPath: string;
  sharedWithRouting: boolean;
  hookConfigPath?: string;
  hookScriptPath?: string;
  skillPath?: string;
  approvalsPath?: string;
}

export interface ClientSpec {
  id: AdvisorMcpClientId;
  label: string;
  defaultAutoMount: boolean;
  mcpContainer: "mcpServers" | "mcp" | "mcp_servers";
  entryFormat: "workbuddy" | "qoder" | "commandcode" | "cline" | "opencode" | "claude" | "codex";
  supportsHooks: boolean;
  supportsSkills: boolean;
  resolvePaths: (home: string, env: NodeJS.ProcessEnv, explicitHome: boolean) => ResolvedClientPaths;
  trustNoteZh: string;
  trustNoteEn: string;
}

export function canonicalClientPath(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(current), ...missing); }
    catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function workbuddyHome(id: "workbuddy" | "workbuddy-ai", home: string, env: NodeJS.ProcessEnv): string {
  const override = env.WORKBUDDY_CONFIG_DIR?.trim() || env.CODEBUDDY_CONFIG_DIR?.trim();
  return override ? resolve(home, override) : join(home, `.${id}`);
}

function qoderHome(id: "qoder" | "qoder-cn", home: string, env: NodeJS.ProcessEnv): string {
  const override = (id === "qoder-cn" ? env.QODERCN_CONFIG_DIR : env.QODER_CONFIG_DIR)?.trim();
  return override ? resolve(home, override) : join(home, `.${id}`);
}

function skillPath(rootDir: string): string {
  return join(rootDir, "skills", ADVISOR_MCP_SERVER_NAME, "SKILL.md");
}

function hookClient(
  id: "workbuddy" | "workbuddy-ai" | "qoder" | "qoder-cn",
  label: string,
  trustNoteZh: string,
  trustNoteEn: string,
): ClientSpec {
  const workbuddy = id === "workbuddy" || id === "workbuddy-ai";
  return {
    id, label, trustNoteZh, trustNoteEn,
    defaultAutoMount: true,
    mcpContainer: "mcpServers",
    entryFormat: workbuddy ? "workbuddy" : "qoder",
    supportsHooks: true,
    supportsSkills: true,
    resolvePaths: (home, env) => {
      const rootDir = workbuddy ? workbuddyHome(id, home, env) : qoderHome(id, home, env);
      return {
        rootDir,
        mcpConfigPath: join(rootDir, workbuddy ? "mcp.json" : "settings.json"),
        sharedWithRouting: !workbuddy,
        hookConfigPath: join(rootDir, "settings.json"),
        hookScriptPath: join(rootDir, "hooks", "opencodex-advisor-notice.sh"),
        skillPath: skillPath(rootDir),
        ...(workbuddy ? { approvalsPath: join(rootDir, "mcp-approvals.json") } : {}),
      };
    },
  };
}

function clineSettingsDir(home: string, env: NodeJS.ProcessEnv): string {
  const override = env.CLINE_DIR?.trim();
  const base = override ? resolve(home, override) : join(home, ".cline");
  return join(base, "data", "settings");
}

function opencodeConfigFile(home: string, env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim() ? resolve(home, env.XDG_CONFIG_HOME.trim()) : join(home, ".config");
  return join(xdg, "opencode", "opencode.json");
}

export const CLIENT_SPECS: Record<AdvisorMcpClientId, ClientSpec> = {
  codex: {
    id: "codex",
    label: "Codex",
    defaultAutoMount: false,
    mcpContainer: "mcp_servers",
    entryFormat: "codex",
    supportsHooks: false,
    supportsSkills: false,
    resolvePaths: codexAdvisorPaths,
    trustNoteZh: "已注册的服务器仍需 Codex 允许工具调用。请在新会话中检查工具状态及本地权限。",
    trustNoteEn: "Registration does not confirm permission to call the tool. Check its availability and local permissions in a new Codex session.",
  },
  workbuddy: hookClient("workbuddy", "WorkBuddy (CN)",
    "写入 mcp.json 与 Prompt Hook 后，仍需在 WorkBuddy 的 MCP 管理页对该服务点击一次「信任」才可生效。",
    "After mounting mcp.json and the prompt hook, click Trust once in WorkBuddy's MCP manager before first use.",
  ),
  "workbuddy-ai": hookClient("workbuddy-ai", "WorkBuddy AI",
    "写入 mcp.json 与 Prompt Hook 后，仍需在 WorkBuddy AI 的 MCP 管理页对该服务点击一次「信任」才可生效。",
    "After mounting mcp.json and the prompt hook, click Trust once in WorkBuddy AI's MCP manager before first use.",
  ),
  qoder: hookClient("qoder", "Qoder",
    "已写入 Qoder settings.json（mcpServers 与 UserPromptSubmit 防遗忘 Hook）及 skills/opencodex-advisor/SKILL.md；首次使用请在 Qoder 设置 -> MCP 页确认已启用且允许调用。",
    "Written to Qoder settings.json (mcpServers + UserPromptSubmit hook) and skills/opencodex-advisor/SKILL.md; verify it is enabled in Qoder Settings -> MCP.",
  ),
  "qoder-cn": hookClient("qoder-cn", "Qoder CN",
    "已写入 Qoder CN settings.json（mcpServers 与 UserPromptSubmit 防遗忘 Hook）及 skills/opencodex-advisor/SKILL.md；首次使用请在 Qoder CN 设置 -> MCP 页确认已启用且允许调用。",
    "Written to Qoder CN settings.json (mcpServers + UserPromptSubmit hook) and skills/opencodex-advisor/SKILL.md; verify it is enabled in Qoder CN Settings -> MCP.",
  ),
  commandcode: {
    id: "commandcode",
    label: "Command Code",
    defaultAutoMount: true,
    mcpContainer: "mcpServers",
    entryFormat: "commandcode",
    supportsHooks: false,
    supportsSkills: false,
    resolvePaths: (home, env) => {
      const override = env.COMMANDCODE_CONFIG_DIR?.trim();
      const rootDir = override ? resolve(home, override) : join(home, ".commandcode");
      return {
        rootDir,
        mcpConfigPath: join(rootDir, "mcp.json"),
        sharedWithRouting: false,
      };
    },
    trustNoteZh: "已写入 Command Code mcp.json；若客户端开启工具确认，请允许 opencodex-advisor。",
    trustNoteEn: "Written to Command Code mcp.json; approve opencodex-advisor if prompted on first call.",
  },
  cline: {
    id: "cline",
    label: "Cline CLI",
    defaultAutoMount: true,
    mcpContainer: "mcpServers",
    entryFormat: "cline",
    supportsHooks: false,
    supportsSkills: false,
    resolvePaths: (home, env) => {
      const settingsDir = clineSettingsDir(home, env);
      return {
        rootDir: dirname(dirname(settingsDir)),
        mcpConfigPath: join(settingsDir, "cline_mcp_settings.json"),
        sharedWithRouting: false,
      };
    },
    trustNoteZh: "已写入 cline_mcp_settings.json（timeout: 900 秒）；首次调用时请在 Cline 中确认允许 consult_advisor（如需自动放行请在 Cline 设置中自行开启）。",
    trustNoteEn: "Written to cline_mcp_settings.json (timeout: 900s); approve consult_advisor when prompted in Cline (or opt into auto-approve in Cline settings).",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    defaultAutoMount: true,
    mcpContainer: "mcp",
    entryFormat: "opencode",
    supportsHooks: false,
    supportsSkills: true,
    resolvePaths: (home, env) => {
      const cfgPath = opencodeConfigFile(home, env);
      return {
        rootDir: dirname(cfgPath),
        mcpConfigPath: cfgPath,
        sharedWithRouting: true,
        skillPath: skillPath(dirname(cfgPath)),
      };
    },
    trustNoteZh: "已写入 opencode.json 的 mcp.opencodex-advisor（enabled: true, timeout: 900000ms），并同步安装防遗忘 Skill。",
    trustNoteEn: "Written to opencode.json under mcp.opencodex-advisor (enabled: true, timeout: 900000ms) alongside the reminder Skill.",
  },
  claude: {
    id: "claude",
    label: "Claude Code",
    defaultAutoMount: false,
    mcpContainer: "mcpServers",
    entryFormat: "claude",
    supportsHooks: false,
    supportsSkills: true,
    resolvePaths: (home, env) => {
      const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() ? resolve(home, env.CLAUDE_CONFIG_DIR.trim()) : join(home, ".claude");
      const claudeJson = env.CLAUDE_CONFIG_DIR?.trim() ? join(claudeDir, ".claude.json") : join(home, ".claude.json");
      return {
        rootDir: claudeDir,
        mcpConfigPath: claudeJson,
        sharedWithRouting: false,
        skillPath: skillPath(claudeDir),
      };
    },
    trustNoteZh: "Claude Code 走 OpenCodex 代理时已内置原生 advisor 工具；如需同时挂载外部 MCP，首次启动需在 CLI 中确认信任。",
    trustNoteEn: "Claude Code already receives built-in proxy advisor when routed; enabling external MCP requires confirming it on next launch.",
  },
};

export function resolveSafeHome(options?: AdvisorMcpSyncOptions): string | undefined {
  if (options?.homeDir) return options.homeDir;
  if (process.env.OCX_TEST_HOME_GUARD === "1" || isBunTestFileProcess()) return undefined;
  return homedir();
}

// An explicit home must never inherit real client config overrides during tests or previews.
export function advisorClientEnv(options?: AdvisorMcpSyncOptions): NodeJS.ProcessEnv {
  return options?.env ?? (options?.homeDir ? {} : process.env);
}

export function resolveOpencodeConfigDir(options?: AdvisorMcpSyncOptions): string {
  if (options?.configDir) return resolve(options.configDir);
  const envHome = options?.env?.OPENCODEX_HOME?.trim();
  if (envHome) {
    const baseHome = options?.homeDir ?? homedir();
    if (envHome === "~") return resolve(baseHome);
    if (envHome.startsWith("~/") || envHome.startsWith("~\\")) {
      return resolve(baseHome, envHome.slice(2));
    }
    return resolve(envHome);
  }
  if (options?.homeDir) return resolve(options.homeDir, ".opencodex");
  return resolve(getConfigDir());
}

export function advisorCommandArgs(
  configDir: string,
  options?: AdvisorMcpSyncOptions,
): { command: string; args: string[]; env: Record<string, string> } {
  const cliEntry = options?.sourceEntrypoint ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");
  const args = selfLaunchArgv(["advisor", "mcp"], {
    ...(options?.isStandaloneExecutable !== undefined ? { isStandaloneExecutable: options.isStandaloneExecutable } : {}),
    sourceEntrypoint: cliEntry,
  });
  return {
    command: options?.execPath ?? process.execPath,
    args,
    env: {
      OPENCODEX_HOME: configDir,
      NO_PROXY: "localhost,127.0.0.1,::1,*.local",
      no_proxy: "localhost,127.0.0.1,::1,*.local",
    },
  };
}

export function buildMcpEntry(spec: ClientSpec, configDir: string, options?: AdvisorMcpSyncOptions): Record<string, unknown> {
  const { command, args, env } = advisorCommandArgs(configDir, options);
  switch (spec.entryFormat) {
    case "workbuddy":
      return {
        command,
        args,
        env: { ...env, OCX_ADVISOR_MCP_WAIT_MS: LONG_MCP_CONSULT_WAIT_MS },
        timeout: ADVISOR_MCP_TIMEOUT_MS,
        description: "OpenCodex Advisor MCP server (consult the configured stronger expert model)",
      };
    case "qoder":
      return { transport: "stdio", command, args, env };
    case "commandcode":
    case "codex":
      return { command, args, env };
    case "cline":
      return {
        command,
        args,
        env: { ...env, OCX_ADVISOR_MCP_WAIT_MS: LONG_MCP_CONSULT_WAIT_MS },
        timeout: CLINE_ADVISOR_MCP_TIMEOUT_SECONDS,
        disabled: false,
      };
    case "opencode":
      return {
        type: "local",
        command: [command, ...args],
        environment: { ...env, OCX_ADVISOR_MCP_WAIT_MS: LONG_MCP_CONSULT_WAIT_MS },
        timeout: ADVISOR_MCP_TIMEOUT_MS,
        enabled: true,
      };
    case "claude":
      return { type: "stdio", command, args, env };
  }
}
