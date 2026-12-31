// DSH config export.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isAbsoluteClientPath, ClientPathError } from "../client-path";
import { isBareNativeRow, type ExportClientSpec, type OpencodeLaunchEnv, type ExportModel, type ExportContext, type ManagedContribution } from "./contracts";
import type { OcxConfig } from "../../types";
import { providerCodexAccountMode } from "../../providers/registry";
import { exportModelList, inputModalitiesForClient, exportModelLabel, knownOutputBudget, singleFragment } from "./model-metadata";
import { OPENCODE_PROVIDER_ID } from "./constants";
import { providerExport } from "./provider-exports";


/** DSH rc.6 accepts text/image; unknown values degrade to text, while audio-only cannot be represented. */
function dshInputModalities(modalities: readonly string[] | undefined): string[] | null {
  return inputModalitiesForClient("pi", modalities) ?? (modalities?.every(value => value === "audio") ? null : ["text"]);
}

export type DshReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type DshWireReasoningEffort = DshReasoningEffort | "ultra";

export interface DshModelEntry {
  id: string;
  name: string;
  input: string[];
  contextWindow?: number;
  /** Output ceiling DSH should treat as the model's real `max_tokens`. */
  maxTokens?: number;
  reasoningEfforts?: Partial<Record<DshReasoningEffort, DshWireReasoningEffort>>;
}

export interface DshProviderBlock {
  displayName: "OpenCodex";
  api: "openai-responses";
  baseURL: string;
  headers: { Authorization: "Bearer ocx_data_dsh" };
  models: DshModelEntry[];
}

export interface DshGeneratedConfig {
  "llm-pi-ai": {
    providers: Record<string, DshProviderBlock>;
  };
}

const DSH_EFFORT_ORDER: readonly DshReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

function dshReasoningEfforts(model: ExportModel): DshModelEntry["reasoningEfforts"] {
  const offered = new Set<string>();
  for (const raw of model.reasoningEfforts ?? []) {
    const effort = raw.trim().toLowerCase();
    if (effort === "ultra" || DSH_EFFORT_ORDER.includes(effort as DshReasoningEffort)) offered.add(effort);
  }
  if (offered.size === 0) return undefined;
  const entries: Array<[DshReasoningEffort, DshWireReasoningEffort]> = [];
  for (const effort of DSH_EFFORT_ORDER) {
    if (effort !== "max") {
      if (offered.has(effort)) entries.push([effort, effort]);
      continue;
    }
    // DSH's key is the selectable level; the value is what it sends on the
    // wire. Preserve OpenCodex's `ultra` spelling when that is the only
    // highest effort, exactly like the rc.6 `max: ultra` contract.
    if (offered.has("max")) entries.push(["max", "max"]);
    else if (offered.has("ultra")) entries.push(["max", "ultra"]);
  }
  return Object.fromEntries(entries);
}

function isKnownSafeDshCombo(model: ExportModel, config: OcxConfig): boolean {
  const combos = (config as { combos?: unknown }).combos;
  if (typeof combos !== "object" || combos === null || Array.isArray(combos)) return false;
  const combo = (combos as Record<string, unknown>)[model.id];
  if (typeof combo !== "object" || combo === null || Array.isArray(combo)) return false;
  const targets = (combo as { targets?: unknown }).targets;
  if (!Array.isArray(targets) || targets.length === 0) return false;
  return targets.every(target => {
    if (typeof target !== "object" || target === null || Array.isArray(target)) return false;
    const provider = (target as { provider?: unknown }).provider;
    const modelId = (target as { model?: unknown }).model;
    return typeof provider === "string"
      && provider.length > 0
      && provider === provider.trim()
      && provider !== "openai"
      && typeof modelId === "string"
      && modelId.length > 0
      && modelId === modelId.trim();
  });
}

export function buildDshClientConfig(ctx: ExportContext): DshGeneratedConfig {
  const direct = providerCodexAccountMode("openai", ctx.config?.providers?.openai) === "direct";
  const models = exportModelList<DshModelEntry>(ctx.models, (model, contextWindow) => {
    if (direct && (isBareNativeRow(model, ctx.config) || (model.native !== true && model.provider === "openai"))) return undefined;
    if (direct && model.provider === "combo" && (!ctx.config || !isKnownSafeDshCombo(model, ctx.config))) return undefined;
    const input = dshInputModalities(model.inputModalities);
    if (input === null) return undefined;
    const maxTokens = contextWindow === undefined ? undefined : knownOutputBudget(contextWindow, model);
    const reasoningEfforts = dshReasoningEfforts(model);
    return {
      id: model.namespaced,
      name: exportModelLabel(model),
      input,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
    };
  });
  return {
    "llm-pi-ai": {
      providers: {
        [OPENCODE_PROVIDER_ID]: {
          displayName: "OpenCodex",
          api: "openai-responses",
          baseURL: ctx.baseUrl,
          headers: { Authorization: "Bearer ocx_data_dsh" },
          models,
        },
      },
    },
  };
}

export const { summarize: summarizeDsh, buildContribution: buildDshContribution } =
  providerExport("dsh", buildDshClientConfig);

/**
 * Where DSH 0.1.7+ reads provider routes: the `llm-pi-ai` row of a profile patch, a top-level YAML
 * list of loader rows.
 */
export const DSH_DESKTOP_PROFILE = "desktop";
export const DSH_TUI_PROFILE = "dsh-tui";
export const DSH_PROFILE_PROVIDER_PATH = ["[id=llm-pi-ai]", "config", "providers", OPENCODE_PROVIDER_ID] as const;

/** A profile patch DSH itself would load: a list whose every row is a mapping. */
export function dshProfilePatchEstablished(parsed: unknown): boolean {
  return Array.isArray(parsed)
    && parsed.every(row => typeof row === "object" && row !== null && !Array.isArray(row));
}

type DshClientId = "dsh" | "dsh-tui";

export function buildDshProfilePatchContribution(ctx: ExportContext, clientId: DshClientId = "dsh"): ManagedContribution {
  const doc = buildDshClientConfig(ctx);
  return singleFragment(clientId, DSH_PROFILE_PROVIDER_PATH, doc["llm-pi-ai"].providers[OPENCODE_PROVIDER_ID]);
}

/** DSH_HOME uses the raw nonblank value; trimming it would name a different path. */
export function dshHomeDir(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  const raw = env.DSH_HOME;
  if (raw === undefined || raw.trim().length === 0) return join(home, ".dsh");
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  if (!isAbsoluteClientPath(raw)) {
    throw new ClientPathError(
      `DSH_HOME must be an absolute path or start with ~; "${raw}" depends on the working directory, `
      + "so opencodex and DSH would disagree about which settings file it names. Use a drive letter or UNC share on Windows.",
    );
  }
  // DSH calls node:path.resolve after tilde expansion. Preserve the raw value
  // for the decision above, then normalize the absolute spelling the same way
  // so both processes bind ownership and locks to one path string.
  return resolve(raw);
}

export function dshConfigPath(env: OpencodeLaunchEnv = process.env, home: string = homedir()): string {
  return join(dshHomeDir(env, home), "settings.yaml");
}

export function dshProfilePatchPath(
  env: OpencodeLaunchEnv = process.env,
  home: string = homedir(),
  profile: typeof DSH_DESKTOP_PROFILE | typeof DSH_TUI_PROFILE = DSH_DESKTOP_PROFILE,
): string {
  return join(dshHomeDir(env, home), "profiles", profile, "cordis.patch.yml");
}

export function dshExportSpec(id: DshClientId): ExportClientSpec {
  return {
    id,
    filename: "settings.yaml",
    destination: env => dshConfigPath(env),
    apiKeyEnv: "",
    exportHint: id === "dsh"
      ? "DSH uses a non-secret loopback bearer placeholder in settings.yaml; loopback needs no key."
      : "Use the DSH TUI integration for $DSH_HOME/profiles/dsh-tui/cordis.patch.yml. This settings.yaml export is for legacy hosts and one-time import. Loopback needs no key.",
    build: buildDshClientConfig,
    format: "yaml",
    summarize: summarizeDsh,
    buildContribution: id === "dsh" ? buildDshContribution : ctx => ({ ...buildDshContribution(ctx), clientId: id }),
    loopbackOnly: true,
  };
}
