import { existsSync } from "node:fs";
import {
  isPlainObject, mcpClientEnv as advisorClientEnv, readJsonObject,
  resolveOpencodeConfigDir, resolveSafeHome, type JsonObj,
} from "../integrations/mcp-client-config";
import type { OcxConfig } from "../types";
import { ADVISOR_SKILL_MARKER, advisorHookCommand, hookStillRegistered, inspectPlainTextFile } from "./client-mcp-artifacts";
import { readRoutedClientSet } from "./client-mcp-ownership";
import {
  ADVISOR_MCP_SERVER_NAME, CLIENT_SPECS,
  type AdvisorMcpSyncOptions, type ClientSpec, type ResolvedClientPaths,
} from "./client-mcp-specs";
import { inspectCodexAdvisorRegistration } from "./codex-mcp-config";
import { ADVISOR_MCP_CLIENT_IDS, resolveAdvisorSettings, type AdvisorMcpClientId } from "./settings";

type AdvisorMcpTrustStatus =
  | "trusted"
  | "action_required"
  | "needs_confirmation"
  | "auto_enabled"
  | "not_mounted";

export interface AdvisorMcpClientStatus {
  clientId: AdvisorMcpClientId;
  label: string;
  detected: boolean;
  routed: boolean;
  mounted: boolean;
  selected: boolean;
  defaultAutoMount: boolean;
  supportsHooks: boolean;
  supportsSkills: boolean;
  hooksMounted: boolean;
  skillMounted: boolean;
  trustStatus: AdvisorMcpTrustStatus;
  registrationOwner?: "opencodex" | "operator";
  configPath: string;
  hookConfigPath?: string;
  skillPath?: string;
  trustNoteZh: string;
  trustNoteEn: string;
}

function readTrustStatus(spec: ClientSpec, paths: ResolvedClientPaths, mcpEntry: unknown): AdvisorMcpTrustStatus {
  if (!isPlainObject(mcpEntry)) return "not_mounted";
  if (paths.approvalsPath) {
    const approvals = readJsonObject(paths.approvalsPath);
    if (!approvals.parseError && approvals.doc) {
      const approved = Object.keys(approvals.doc).some(key => key.endsWith(`::${ADVISOR_MCP_SERVER_NAME}`));
      return approved ? "trusted" : "action_required";
    }
    return "action_required";
  }
  if (spec.id === "cline") {
    const disabled = mcpEntry.disabled === true;
    const autoApprove = Array.isArray(mcpEntry.autoApprove) && mcpEntry.autoApprove.includes("consult_advisor");
    return !disabled && autoApprove ? "trusted" : "needs_confirmation";
  }
  if (spec.id === "opencode") {
    return mcpEntry.enabled === false ? "needs_confirmation" : "auto_enabled";
  }
  return "needs_confirmation";
}

function hasSkillMarker(path: string): boolean {
  const file = inspectPlainTextFile(path);
  return file.state === "text" && file.text.includes(ADVISOR_SKILL_MARKER);
}

export function inspectAdvisorMcpClientStatus(
  clientId: AdvisorMcpClientId,
  config: Pick<OcxConfig, "advisor">,
  options?: AdvisorMcpSyncOptions,
  routedSet?: Set<string>,
): AdvisorMcpClientStatus {
  const spec = CLIENT_SPECS[clientId];
  const home = resolveSafeHome(options);
  const env = advisorClientEnv(options);
  if (!home) {
    const settings = resolveAdvisorSettings(config);
    return {
      clientId,
      label: spec.label,
      detected: false,
      routed: false,
      mounted: false,
      selected: settings.mcpClients ? settings.mcpClients.includes(clientId) : false,
      defaultAutoMount: spec.defaultAutoMount,
      supportsHooks: spec.supportsHooks,
      supportsSkills: spec.supportsSkills,
      hooksMounted: false,
      skillMounted: false,
      trustStatus: "not_mounted",
      configPath: "",
      trustNoteZh: spec.trustNoteZh,
      trustNoteEn: spec.trustNoteEn,
    };
  }
  const configDir = resolveOpencodeConfigDir(options);
  const paths = spec.resolvePaths(home, env, options?.homeDir !== undefined);
  const routed = (routedSet ?? readRoutedClientSet(configDir)).has(clientId);
  const codex = clientId === "codex" ? inspectCodexAdvisorRegistration(paths.mcpConfigPath, ADVISOR_MCP_SERVER_NAME, configDir) : undefined;
  const read = codex ? null : readJsonObject(paths.mcpConfigPath);
  const container = read?.doc && isPlainObject(read.doc[spec.mcpContainer]) ? (read.doc[spec.mcpContainer] as JsonObj) : undefined;
  const mcpEntry = container?.[ADVISOR_MCP_SERVER_NAME];
  const mounted = codex?.mounted ?? isPlainObject(mcpEntry);
  const detected = mounted || routed || existsSync(paths.rootDir) || existsSync(paths.mcpConfigPath);

  const hooksMounted = !!(spec.supportsHooks && paths.hookConfigPath && paths.hookScriptPath
    && hookStillRegistered(paths.hookConfigPath, advisorHookCommand(paths.hookScriptPath), false));
  const skillMounted = !!(spec.supportsSkills && paths.skillPath && hasSkillMarker(paths.skillPath));

  const settings = resolveAdvisorSettings(config);
  const selected = settings.mcpClients
    ? settings.mcpClients.includes(clientId)
    : settings.autoMountMcp && spec.defaultAutoMount && routed;

  return {
    clientId,
    label: spec.label,
    detected,
    routed,
    mounted,
    selected,
    defaultAutoMount: spec.defaultAutoMount,
    supportsHooks: spec.supportsHooks,
    supportsSkills: spec.supportsSkills,
    hooksMounted,
    skillMounted,
    trustStatus: codex ? (codex.mounted || codex.unreadable ? "action_required" : "not_mounted") : readTrustStatus(spec, paths, mcpEntry),
    ...(codex?.registrationOwner ? { registrationOwner: codex.registrationOwner } : {}),
    configPath: paths.mcpConfigPath,
    ...(paths.hookConfigPath ? { hookConfigPath: paths.hookConfigPath } : {}),
    ...(paths.skillPath ? { skillPath: paths.skillPath } : {}),
    trustNoteZh: spec.trustNoteZh,
    trustNoteEn: spec.trustNoteEn,
  };
}

export function listAdvisorMcpClientStatuses(
  config: Pick<OcxConfig, "advisor">,
  options?: AdvisorMcpSyncOptions,
): AdvisorMcpClientStatus[] {
  const home = resolveSafeHome(options);
  const routedSet = home ? readRoutedClientSet(resolveOpencodeConfigDir(options)) : new Set<string>();
  return ADVISOR_MCP_CLIENT_IDS.map(clientId => inspectAdvisorMcpClientStatus(clientId, config, options, routedSet));
}
