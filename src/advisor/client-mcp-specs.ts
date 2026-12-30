import { join } from "node:path";
import {
  buildClientMcpEntry, MCP_CALL_TIMEOUT_MS, MCP_CLIENTS, ocxMcpCommand,
  type JsonObj, type McpClientLocation, type McpClientOptions, type McpServerCommand,
} from "../integrations/mcp-client-config";
import { codexAdvisorPaths } from "./codex-mcp-config";
import type { AdvisorMcpClientId } from "./settings";

export const ADVISOR_MCP_SERVER_NAME = "opencodex-advisor";

export type AdvisorMcpSyncOptions = McpClientOptions;

export interface ResolvedClientPaths extends McpClientLocation {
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

function skillPath(rootDir: string): string {
  return join(rootDir, "skills", ADVISOR_MCP_SERVER_NAME, "SKILL.md");
}

function hookClient(
  id: "workbuddy" | "workbuddy-ai" | "qoder" | "qoder-cn",
  trustNoteZh: string,
  trustNoteEn: string,
): ClientSpec {
  const workbuddy = id === "workbuddy" || id === "workbuddy-ai";
  return {
    ...MCP_CLIENTS[id],
    trustNoteZh, trustNoteEn,
    defaultAutoMount: true,
    supportsHooks: true,
    supportsSkills: true,
    resolvePaths: (home, env) => {
      const location = MCP_CLIENTS[id].locate(home, env);
      const { rootDir } = location;
      return {
        ...location,
        hookConfigPath: join(rootDir, "settings.json"),
        hookScriptPath: join(rootDir, "hooks", "opencodex-advisor-notice.sh"),
        skillPath: skillPath(rootDir),
        ...(workbuddy ? { approvalsPath: join(rootDir, "mcp-approvals.json") } : {}),
      };
    },
  };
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
  workbuddy: hookClient("workbuddy",
    "写入 mcp.json 与 Prompt Hook 后，仍需在 WorkBuddy 的 MCP 管理页对该服务点击一次「信任」才可生效。",
    "After mounting mcp.json and the prompt hook, click Trust once in WorkBuddy's MCP manager before first use.",
  ),
  "workbuddy-ai": hookClient("workbuddy-ai",
    "写入 mcp.json 与 Prompt Hook 后，仍需在 WorkBuddy AI 的 MCP 管理页对该服务点击一次「信任」才可生效。",
    "After mounting mcp.json and the prompt hook, click Trust once in WorkBuddy AI's MCP manager before first use.",
  ),
  qoder: hookClient("qoder",
    "已写入 Qoder settings.json（mcpServers 与 UserPromptSubmit 防遗忘 Hook）及 skills/opencodex-advisor/SKILL.md；首次使用请在 Qoder 设置 -> MCP 页确认已启用且允许调用。",
    "Written to Qoder settings.json (mcpServers + UserPromptSubmit hook) and skills/opencodex-advisor/SKILL.md; verify it is enabled in Qoder Settings -> MCP.",
  ),
  "qoder-cn": hookClient("qoder-cn",
    "已写入 Qoder CN settings.json（mcpServers 与 UserPromptSubmit 防遗忘 Hook）及 skills/opencodex-advisor/SKILL.md；首次使用请在 Qoder CN 设置 -> MCP 页确认已启用且允许调用。",
    "Written to Qoder CN settings.json (mcpServers + UserPromptSubmit hook) and skills/opencodex-advisor/SKILL.md; verify it is enabled in Qoder CN Settings -> MCP.",
  ),
  commandcode: {
    ...MCP_CLIENTS.commandcode,
    defaultAutoMount: true,
    supportsHooks: false,
    supportsSkills: false,
    resolvePaths: MCP_CLIENTS.commandcode.locate,
    trustNoteZh: "已写入 Command Code mcp.json；若客户端开启工具确认，请允许 opencodex-advisor。",
    trustNoteEn: "Written to Command Code mcp.json; approve opencodex-advisor if prompted on first call.",
  },
  cline: {
    ...MCP_CLIENTS.cline,
    defaultAutoMount: true,
    supportsHooks: false,
    supportsSkills: false,
    resolvePaths: MCP_CLIENTS.cline.locate,
    trustNoteZh: `已写入 cline_mcp_settings.json（timeout: ${MCP_CALL_TIMEOUT_MS / 1_000} 秒）；首次调用时请在 Cline 中确认允许 consult_advisor（如需自动放行请在 Cline 设置中自行开启）。`,
    trustNoteEn: `Written to cline_mcp_settings.json (timeout: ${MCP_CALL_TIMEOUT_MS / 1_000}s); approve consult_advisor when prompted in Cline (or opt into auto-approve in Cline settings).`,
  },
  opencode: {
    ...MCP_CLIENTS.opencode,
    defaultAutoMount: true,
    supportsHooks: false,
    supportsSkills: true,
    resolvePaths: (home, env) => {
      const location = MCP_CLIENTS.opencode.locate(home, env);
      return { ...location, skillPath: skillPath(location.rootDir) };
    },
    trustNoteZh: `已写入 opencode.json 的 mcp.opencodex-advisor（enabled: true, timeout: ${MCP_CALL_TIMEOUT_MS}ms），并同步安装防遗忘 Skill。`,
    trustNoteEn: `Written to opencode.json under mcp.opencodex-advisor (enabled: true, timeout: ${MCP_CALL_TIMEOUT_MS}ms) alongside the reminder Skill.`,
  },
  claude: {
    ...MCP_CLIENTS.claude,
    defaultAutoMount: false,
    supportsHooks: false,
    supportsSkills: true,
    resolvePaths: (home, env) => {
      const location = MCP_CLIENTS.claude.locate(home, env);
      return { ...location, skillPath: skillPath(location.rootDir) };
    },
    trustNoteZh: "Claude Code 走 OpenCodex 代理时已内置原生 advisor 工具；如需同时挂载外部 MCP，首次启动需在 CLI 中确认信任。",
    trustNoteEn: "Claude Code already receives built-in proxy advisor when routed; enabling external MCP requires confirming it on next launch.",
  },
};

export function advisorCommandArgs(configDir: string, options?: AdvisorMcpSyncOptions): McpServerCommand {
  return ocxMcpCommand(["advisor", "mcp"], configDir, options);
}

export function buildMcpEntry(spec: ClientSpec, configDir: string, options?: AdvisorMcpSyncOptions): JsonObj {
  const { command, args, env } = advisorCommandArgs(configDir, options);
  switch (spec.entryFormat) {
    case "commandcode":
    case "codex":
      return { command, args, env };
    default:
      return buildClientMcpEntry(spec.entryFormat, { command, args, env }, {
        waitVariable: "OCX_ADVISOR_MCP_WAIT_MS",
        description: "OpenCodex Advisor MCP server (consult the configured stronger expert model)",
      });
  }
}
