/**
 * Fields of `claudeCode` that only a later build knows, when that build changes them in the file while this
 * one runs. `claudeCode` is saved as one block, so without this the running copy would replace them.
 *
 * This build has no way to edit such a field, so the file is right about it. The fields it does know are
 * left alone here: whether a request set or cleared one cannot be told from the values.
 */
import { CLAUDE_TIERS } from "../claude/tier-model-edits";
import type { OcxClaudeCodeConfig } from "../types";

type ConfigRecord = Record<string, unknown>;
type Reconcile = (live: ConfigRecord, baseline: ConfigRecord, persisted: ConfigRecord, skipped: ReadonlySet<string>) => void;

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

/** `live` with the file's value for every field and Claude tier this build does not know. */
export function withLaterClaudeCodeFields(
  live: OcxClaudeCodeConfig | undefined, baseline: unknown, persisted: unknown, reconcile: Reconcile,
): OcxClaudeCodeConfig | undefined {
  // A block removed from the file took its later fields with it. A malformed one says nothing about them.
  const disk = persisted === undefined ? {} : record(persisted);
  if (!live || !disk) return live;
  const before = record(baseline) ?? {};
  const next = structuredClone(live) as ConfigRecord;
  reconcile(next, before, disk, KNOWN_FIELDS);
  // Always merged: clearing the last known tier looks like a reset here, so the save is told of a reset.
  const tiers = record(next.tierModels) ?? {};
  reconcile(tiers, record(before.tierModels) ?? {}, record(disk.tierModels) ?? {}, KNOWN_TIERS);
  if (Object.keys(tiers).length > 0) next.tierModels = tiers;
  else delete next.tierModels;
  return next as OcxClaudeCodeConfig;
}
