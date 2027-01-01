import { CLAUDE_TIERS } from "../claude/tier-model-edits";
import type { OcxClaudeCodeConfig } from "../types";

type ConfigRecord = Record<string, unknown>;
type Reconcile = (live: ConfigRecord, baseline: ConfigRecord, persisted: ConfigRecord, skipped?: ReadonlySet<string>) => void;

const KNOWN_FIELDS: ReadonlySet<string> = new Set(Object.keys({
  cliFirstParty: true, extraConfigDirs: true, stabilizePromptCache: true, compactGuidance: true,
  compatibility: true, enabled: true, nativePassthrough: true, anthropicBaseUrl: true, bodyStallSec: true,
  bodyMaxBytes: true, model: true, smallFastModel: true, modelMap: true, classifierModel: true,
  classifierFallbacks: true, classifierStage1: true, classifierEffort: true, classifierStage1Effort: true,
  systemEnv: true, authMode: true, authModeMigratedAt: true, maxContextTokens: true,
  alwaysEnableEffort: true, tierModels: true, autoContext: true, autoCompactWindow: true,
  contextAccounting: true, intercept: true, blockedSkills: true, injectAgents: true, subagentEffort: true,
  subagentModelForce: true, webSearchSidecar: true, visionSidecar: true, desktopProfile: true,
  desktopMode: true, desktopAutoApply: true, desktopNativeModels: true, desktopModelVisibility: true,
  cliModelVisibility: true, remoteHosts: true, appendOnlyToolLoadingModels: true,
  chatToolDispatchModels: true, toolSearch: true,
} satisfies Record<keyof OcxClaudeCodeConfig, true>));
const KNOWN_TIERS: ReadonlySet<string> = new Set(CLAUDE_TIERS);

const record = (value: unknown): ConfigRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as ConfigRecord : undefined;

/** Keep the live edit and adopt independent changes made since this instance loaded. */
export function withLaterClaudeCodeFields(
  live: OcxClaudeCodeConfig | undefined, baseline: unknown, persisted: unknown, reconcile: Reconcile,
  equal: (left: unknown, right: unknown) => boolean,
): OcxClaudeCodeConfig | undefined {
  // A block removed from the file took its later fields with it. A malformed one says nothing about them.
  const disk = persisted === undefined ? {} : record(persisted);
  if (!live || !disk) return live;
  const before = record(baseline) ?? {};
  const next = structuredClone(live) as ConfigRecord;
  const skipped = new Set(["tierModels"]);
  const atomicSelections = [
    "webSearchSidecar", "visionSidecar", "subagentModelForce", "desktopProfile",
    "cliModelVisibility", "desktopModelVisibility",
  ] satisfies (keyof OcxClaudeCodeConfig)[];
  for (const key of atomicSelections) {
    if (!equal(next[key], before[key])) skipped.add(key);
  }
  if (next.authModeMigratedAt && !disk.authModeMigratedAt) skipped.add("authModeMigratedAt");
  reconcile(next, before, disk, persisted === undefined ? KNOWN_FIELDS : skipped);
  const tiers = record(next.tierModels) ?? {};
  reconcile(tiers, record(before.tierModels) ?? {}, record(disk.tierModels) ?? {}, persisted === undefined ? KNOWN_TIERS : undefined);
  if (Object.keys(tiers).length > 0) next.tierModels = tiers;
  else delete next.tierModels;
  return next as OcxClaudeCodeConfig;
}
