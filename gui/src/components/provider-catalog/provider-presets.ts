import { providerTier, type ProviderTier, type WorkspaceProvider, type WorkspaceItem } from "../../provider-workspace/catalog";
import { isLocalProvider } from "../../provider-workspace/kind";
import { isSubscriptionCliProvider } from "../../provider-workspace/subscription-cli";
import type { ProviderPayload } from "../../provider-payload";

/** Row shape returned by GET /api/provider-presets (mirrors DerivedProviderPreset). */
export interface CatalogPreset {
  id: string;
  label: string;
  adapter: string;
  baseUrl: string;
  responsesPath?: string;
  defaultModel?: string;
  /** "oauth": account login · "forward": ChatGPT passthrough · "key": API key · "local": local scaffold. */
  auth: "oauth" | "forward" | "key" | "local";
  /** OAuth registry id (for auth === "oauth"). */
  oauthProvider?: string;
  /** Where to create/copy the API key (for auth === "key" catalog providers). */
  dashboardUrl?: string;
  note?: string;
  /** API key is optional — provider works without one (keyless free). */
  keyOptional?: boolean;
  /** Free pricing — may still require an API key (e.g. NVIDIA NIM). */
  freeTier?: boolean;
  /** Sponsor tier (SPONSORS.md). Sponsor rows are pinned to the top of their tab and chipped. */
  sponsor?: "main" | "standard";
  sponsorUrl?: string;
  baseUrlChoices?: Array<{ id: string; label: string; baseUrl?: string }>;
  codexAccountMode?: "direct" | "pool";
  provider?: ProviderPayload;
}

/** A configured name alone cannot identify a sponsor after its endpoint is edited. */
export function matchingWorkspacePreset(item: WorkspaceItem, presets: CatalogPreset[]): CatalogPreset | undefined {
  const endpoint = (value: string) => {
    try {
      const url = new URL(value.trim());
      if (url.username || url.password || url.search || url.hash) return undefined;
      return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    } catch { return undefined; }
  };
  const base = endpoint(item.baseUrl);
  if (!base) return undefined;
  return presets.find(preset => preset.id === item.name && preset.adapter === item.adapter
    && endpoint(preset.baseUrl) === base);
}

function presetTierInput(preset: CatalogPreset): WorkspaceProvider {
  return {
    adapter: preset.adapter,
    baseUrl: preset.baseUrl,
    authMode: preset.auth,
    freeTier: !!preset.freeTier,
    keyOptional: !!preset.keyOptional,
  };
}

/** Three-way tier for a catalog preset row (accounts wins over free; else paid). */
export function presetTier(preset: CatalogPreset): ProviderTier {
  return providerTier(preset.id, presetTierInput(preset));
}

export type CatalogTier = "acp" | "accounts" | "free" | "paid" | "local";

function isLocalCatalogPreset(preset: CatalogPreset): boolean {
  return isLocalProvider(presetTierInput(preset));
}

export function bucketPresets(presets: CatalogPreset[]): Record<CatalogTier, CatalogPreset[]> {
  const buckets: Record<CatalogTier, CatalogPreset[]> = { acp: [], accounts: [], free: [], paid: [], local: [] };
  for (const preset of presets) {
    if (isSubscriptionCliProvider(preset)) {
      buckets.acp.push(preset);
      continue;
    }
    const tier = presetTier(preset);
    if (tier === "accounts" || preset.auth === "oauth") {
      buckets.accounts.push(preset);
      continue;
    }
    const bucket: CatalogTier = isLocalCatalogPreset(preset) ? "local" : tier;
    buckets[bucket].push(preset);
  }
  return buckets;
}

/** Case-insensitive search across label and id only (never adapter/baseUrl). */
export function filterPresets(presets: CatalogPreset[], query: string): CatalogPreset[] {
  const q = query.trim().toLowerCase();
  if (!q) return presets;
  return presets.filter(p => p.label.toLowerCase().includes(q) || p.id.toLowerCase().includes(q));
}

/** Every nonempty note has a full-text route: rendered clipping depends on width,
 * adapter chips and badges, so no character threshold can safely hide the control. */
export function noteNeedsReveal(note: string | undefined): boolean {
  return !!note?.trim();
}

const LOCAL_QUERY_ALIASES = new Set(["local", "localhost", "ollama", "vllm", "lmstudio", "lm studio", "self-hosted", "selfhosted"]);

export function matchesCatalogQuery(preset: CatalogPreset, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (preset.label.toLowerCase().includes(q)) return true;
  if (preset.id.toLowerCase().includes(q)) return true;
  if (preset.adapter.toLowerCase() === q) return true;
  return LOCAL_QUERY_ALIASES.has(q) && isLocalCatalogPreset(preset);
}

export function sortCatalogMatches(presets: CatalogPreset[], query: string): CatalogPreset[] {
  const q = query.trim().toLowerCase();
  if (!q) return presets;
  const rank = (p: CatalogPreset): number => {
    const label = p.label.toLowerCase();
    const id = p.id.toLowerCase();
    if (id === q || label === q) return 0;
    if (label.startsWith(q) || id.startsWith(q)) return 1;
    return 2;
  };
  return presets
    .map((preset, index) => ({ preset, index }))
    .sort((a, b) => rank(a.preset) - rank(b.preset) || a.index - b.index)
    .map(entry => entry.preset);
}

export function dropPresetsCoveredByAccounts(
  presets: CatalogPreset[],
  accountRows: readonly { id: string }[],
): CatalogPreset[] {
  if (accountRows.length === 0) return presets;
  const covered = new Set(accountRows.map(row => row.id));
  return presets.filter(preset => !covered.has(preset.id));
}

const SPONSOR_RANK: Record<NonNullable<CatalogPreset["sponsor"]>, number> = { main: 0, standard: 1 };

export function pinSponsors(presets: CatalogPreset[]): CatalogPreset[] {
  const sponsors = presets.filter(p => p.sponsor);
  if (sponsors.length === 0) return presets;
  sponsors.sort((a, b) =>
    SPONSOR_RANK[a.sponsor!] - SPONSOR_RANK[b.sponsor!]
    || a.label.localeCompare(b.label, undefined, { sensitivity: "base" })
    || a.id.localeCompare(b.id));
  return [...sponsors, ...presets.filter(p => !p.sponsor)];
}
