import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OcxConfig } from "../../types";

export interface OptionalEngineBlocker {
  kind: "feature";
  id: string;
  message: string;
}

export interface EngineBlockerContext {
  config?: Partial<OcxConfig> | null;
  precomputedConfigBlockers?: readonly OptionalEngineBlocker[];
  configDir?: string;
  env?: Record<string, string | undefined>;
}

const MAX_PASSIVE_JSON_BYTES = 256 * 1024;
const MAX_PASSIVE_CONFIG_BYTES = 2 * 1024 * 1024;

function readBoundedJsonNoFollow(path: string, maxBytes = MAX_PASSIVE_JSON_BYTES): unknown {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasActiveSessionInspectorOnDisk(configDir: string | undefined, env: Record<string, string | undefined>): boolean {
  if (env.OPENCODEX_SESSION_INSPECTOR === "1") return true;
  if (!configDir) return false;
  const parsed = readBoundedJsonNoFollow(join(configDir, "session-inspector", "settings.json"));
  return isObjectRecord(parsed) && parsed.enabled === true;
}

// Keep direct bounded file reads here rather than importing src/lab/ so core-lab-boundary stays intact.
function hasLabAutomationOnDisk(configDir: string | undefined): boolean {
  if (!configDir) return false;
  const labDir = join(configDir, "lab");
  const combined = readBoundedJsonNoFollow(join(labDir, "automation-config.json"));
  if (isObjectRecord(combined) && isObjectRecord(combined.policy)) {
    return combined.policy.enabled === true;
  }
  const legacy = readBoundedJsonNoFollow(join(labDir, "automation-policy.json"));
  return isObjectRecord(legacy) && legacy.enabled === true;
}

function hasRemoteLinkStoreEntries(configDir: string | undefined): boolean {
  if (!configDir) return false;
  const parsed = readBoundedJsonNoFollow(join(configDir, "link", "links.json"));
  return isObjectRecord(parsed) && Array.isArray(parsed.links) && parsed.links.length > 0;
}

function hasJevCombo(config: Partial<OcxConfig>): boolean {
  if (!isObjectRecord(config.combos)) return false;
  for (const combo of Object.values(config.combos)) {
    if (isObjectRecord(combo) && combo.strategy === "jev") return true;
  }
  return false;
}

function hasClaudeIntercept(config: Partial<OcxConfig>): boolean {
  const claude = config.claudeCode;
  if (!isObjectRecord(claude)) return false;
  if (claude.enabled !== false && isObjectRecord(claude.intercept)
    && claude.intercept.enabled !== false && Object.keys(claude.intercept).length > 0) {
    return true;
  }
  return claude.cliFirstParty === true
    || claude.desktopMode === "first-party"
    || claude.systemEnv === true;
}

function hasClaudeRemote(config: Partial<OcxConfig>): boolean {
  const claude = config.claudeCode;
  if (!isObjectRecord(claude) || !Array.isArray(claude.remoteHosts)) return false;
  return claude.remoteHosts.some(host => isObjectRecord(host) && host.enabled !== false);
}

function hasAdvisor(config: Partial<OcxConfig>): boolean {
  const advisor = config.advisor;
  return isObjectRecord(advisor) && (advisor.enabled === true || advisor.autoMountMcp === true);
}

function hasLabRoutingProfile(config: Partial<OcxConfig>): boolean {
  return isObjectRecord(config.routingProfiles) && Object.keys(config.routingProfiles).length > 0;
}

function hasRemoteLinkConfig(config: Partial<OcxConfig>): boolean {
  return config.linkRequestCompression === true || config.linkResponsesWebsocket === true;
}

export function evaluateConfigOptionalEngineBlockers(
  config: Partial<OcxConfig> | null | undefined,
): OptionalEngineBlocker[] {
  if (!config || !isObjectRecord(config)) return [];
  const blockers: OptionalEngineBlocker[] = [];
  if (config.runtimeRole === "client" || isObjectRecord(config.client)) {
    blockers.push({
      kind: "feature",
      id: "client-role",
      message: "Remote client role is not supported by the Rust engine.",
    });
  }
  if (config.runtimeRole === "hub" || (isObjectRecord(config.hub?.managementIngress) && config.hub.managementIngress.enabled === true)) {
    blockers.push({
      kind: "feature",
      id: "hub-role",
      message: "Remote hub role is not supported by the Rust engine.",
    });
  }
  if (hasRemoteLinkConfig(config)) {
    blockers.push({
      kind: "feature",
      id: "remote-link-home",
      message: "Remote Link Home is not supported by the Rust engine.",
    });
  }
  if (hasClaudeRemote(config)) {
    blockers.push({
      kind: "feature",
      id: "claude-remote",
      message: "Claude remote SSH hosts are not supported by the Rust engine.",
    });
  }
  if (hasClaudeIntercept(config)) {
    blockers.push({
      kind: "feature",
      id: "claude-intercept",
      message: "Claude first-party intercept is not supported by the Rust engine.",
    });
  }
  if (hasAdvisor(config)) {
    blockers.push({
      kind: "feature",
      id: "advisor",
      message: "Advisor sidecar is not supported by the Rust engine.",
    });
  }
  if (hasJevCombo(config)) {
    blockers.push({
      kind: "feature",
      id: "jev",
      message: "JEV combo routing strategy is not supported by the Rust engine.",
    });
  }
  if (hasLabRoutingProfile(config)) {
    blockers.push({
      kind: "feature",
      id: "lab-routing-profile",
      message: "Compatibility Lab routing profiles are not supported by the Rust engine.",
    });
  }
  if (isObjectRecord(config.desktopCompatibility) && (config.desktopCompatibility.startOnProxyStart === true || config.desktopCompatibility.routedProviderUnlock === true)) {
    blockers.push({
      kind: "feature",
      id: "desktop-compatibility",
      message: "Desktop compatibility observation is not supported by the Rust engine.",
    });
  }
  if (isObjectRecord(config.tokenGuardian) && config.tokenGuardian.enabled === true) {
    blockers.push({
      kind: "feature",
      id: "token-guardian",
      message: "Token Guardian background refresh is not supported by the Rust engine.",
    });
  }
  if (isObjectRecord(config.agyDelegation) && config.agyDelegation.enabled === true) {
    blockers.push({
      kind: "feature",
      id: "agy-delegation",
      message: "Antigravity task delegation is not supported by the Rust engine.",
    });
  }
  if ((isObjectRecord(config.openaiBatch) && config.openaiBatch.enabled === true) || config.openaiBatchAccess === "read-only") {
    blockers.push({
      kind: "feature",
      id: "openai-batch",
      message: "OpenAI Batch API relay is not supported by the Rust engine.",
    });
  }
  if (isObjectRecord(config.quotaResetNotify) && config.quotaResetNotify.enabled === true) {
    blockers.push({
      kind: "feature",
      id: "quota-reset-notify",
      message: "Quota reset notifications are not supported by the Rust engine.",
    });
  }
  return blockers;
}

function evaluateDiskOptionalEngineBlockers(
  configDir: string | undefined,
  env: Record<string, string | undefined> = process.env,
): OptionalEngineBlocker[] {
  const blockers: OptionalEngineBlocker[] = [];
  if (hasRemoteLinkStoreEntries(configDir)) {
    blockers.push({
      kind: "feature",
      id: "remote-link-home",
      message: "Remote Link Home is not supported by the Rust engine.",
    });
  }
  if (hasActiveSessionInspectorOnDisk(configDir, env)) {
    blockers.push({
      kind: "feature",
      id: "session-inspector",
      message: "Session Inspector is not supported by the Rust engine.",
    });
  }
  if (hasLabAutomationOnDisk(configDir)) {
    blockers.push({
      kind: "feature",
      id: "lab-routing-profile",
      message: "Compatibility Lab automation is not supported by the Rust engine.",
    });
  }
  return blockers;
}

function readPassiveConfigFromDir(configDir: string | undefined): Partial<OcxConfig> | null {
  if (!configDir) return null;
  const parsed = readBoundedJsonNoFollow(join(configDir, "config.json"), MAX_PASSIVE_CONFIG_BYTES);
  return isObjectRecord(parsed) ? (parsed as Partial<OcxConfig>) : null;
}

export function evaluateLinkAndOptionalEngineBlockers(
  context: EngineBlockerContext = {},
): OptionalEngineBlocker[] {
  const configBlockers = context.precomputedConfigBlockers
    ?? evaluateConfigOptionalEngineBlockers(
      context.config !== undefined ? context.config : readPassiveConfigFromDir(context.configDir),
    );
  const diskBlockers = evaluateDiskOptionalEngineBlockers(context.configDir, context.env ?? process.env);
  const seen = new Set<string>();
  const unique: OptionalEngineBlocker[] = [];
  for (const blocker of [...configBlockers, ...diskBlockers]) {
    if (seen.has(blocker.id)) continue;
    seen.add(blocker.id);
    unique.push(blocker);
  }
  return unique;
}
