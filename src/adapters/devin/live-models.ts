/** Live Devin / Cognition model discovery via GetCascadeModelConfigs. */
import { isNewReasoningLevel } from "../../reasoning-effort";
import type { AdapterReasoningLog } from "../base";
import { getCachedCatalog, type CacheEntry, type ModelCatalogEntry } from "./cloud-direct";

const DEFAULT_HOST = "https://server.codeium.com";

/** Degraded-mode fallback shown when there is no API key or live discovery fails. */
export const DEVIN_STATIC_MODELS = [
  // 261125: SWE-2.1 (cognition.com/blog/swe-2-1); uid swe-2-1 read from the live catalog.
  "swe-2-1",
  "swe-1-7",
  "swe-1-7-lightning",
  "gpt-5-6-sol",
  "gpt-5-6-luna",
  "gpt-5-6-terra",
  // 260923 preemptive: GPT-6 Sol and Luna (OpenAI announced 2026-09-22) added ahead of this provider's own catalog; mirrors the GPT-5.6 Sol/Luna rows.
  "gpt-6-sol",
  "gpt-6-luna",
  // 260930 preemptive: GPT-6.1 Sol (devin.ai/blog/gpt-6-1-sol says it is live; the uid is not published).
  // Spelled the way Devin spells gpt-5.6-sol; live discovery replaces this seed once a credential is present.
  "gpt-6-1-sol",
  // 261027 preemptive: GPT-6.1 Terra (mirrors Devin's GPT-6.1 Sol seed; uid unverified).
  "gpt-6-1-terra",
  // 261118 preemptive: GPT-6.2 Sol and Astra (mirror Devin's GPT-6.1 Sol seed; uids unverified).
  "gpt-6-2-sol",
  "gpt-6-2-astra",
  // 261212 preemptive: GPT-6.3 Astra (mirrors Devin's GPT-6.1 Sol seed; uid unverified).
  "gpt-6-3-astra",
  "claude-opus-4-8",
  // 261110: Claude Fable 5.2 (docs.devin.ai/desktop/models; uid claude-fable-5-2-<effort>).
  "claude-fable-5-2",
  "claude-fable-5-1",
  "claude-sonnet-5",
  "glm-5-2",
  "kimi-k2-7",
  "grok-4-5",
  "grok-4-7",
] as const;

/** Degraded-mode context windows, used only when live discovery cannot run. */
export const DEVIN_MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  // 261125: live catalog context_window 262_144 on every swe-2-1 row, Ultrafast included.
  "swe-2-1": 262_144,
  // 261112: live catalog context_window 850_000; a real turn completed at 754,971 total.
  "swe-2": 850_000,
  // 261112: live catalog also advertises 850_000, but observed turns terminate at
  // totalTokens 262,140 -- the serving bound is ~256KiB, not the catalog figure.
  "swe-2-flash": 262_000,
  "swe-1-7": 262_000,
  "swe-1-7-lightning": 202_752,
  "swe-1-6": 200_000,
  "gpt-5-6-sol": 1_000_000,
  "gpt-5-6-luna": 1_000_000,
  "gpt-5-6-terra": 1_000_000,
  "gpt-6-astra": 1_000_000,
  "gpt-6-sol": 1_000_000,
  "gpt-6-luna": 1_000_000,
  // 260930 preemptive: unmeasured; mirrors the GPT-6 Sol row Cognition serves.
  "gpt-6-1-sol": 1_000_000,
  // 261027 preemptive: GPT-6.1 Terra (unmeasured; mirrors Devin's GPT-6.1 Sol window).
  "gpt-6-1-terra": 1_000_000,
  // 261118 preemptive: GPT-6.2 Sol and Astra (unmeasured; mirror Devin's GPT-6.1 Sol window).
  "gpt-6-2-sol": 1_000_000,
  "gpt-6-2-astra": 1_000_000,
  // 261212 preemptive: GPT-6.3 Astra (unmeasured; mirrors Devin's GPT-6.1 Sol window).
  "gpt-6-3-astra": 1_000_000,
  "claude-opus-4-8": 1_000_000,
  // 260923: read from the live catalog (devin/claude-opus-5-5 context_length 1_000_000).
  // 261222 preemptive: Opus 5.6 and Sonnet 5.6 (1M per Anthropic), ahead of Devin live discovery.
  "claude-opus-5-6": 1_000_000,
  "claude-sonnet-5-6": 1_000_000,
  "claude-opus-5-5": 1_000_000,
  "claude-opus-5": 1_000_000,
  "claude-fable-5-2": 1_000_000,
  "claude-fable-5-1": 1_000_000,
  // 260929 preemptive: Claude Sonnet 5.5 (1M per Anthropic) seeded before Devin's live catalog lists it.
  "claude-sonnet-5-5": 1_000_000,
  // 261008 preemptive: Haiku 5.5 (1M per Anthropic), ahead of Devin live discovery.
  "claude-haiku-5-5": 1_000_000,
  "claude-sonnet-5": 1_000_000,
  "glm-5-2": 200_000,
  "glm-5-3": 1_048_576,
  "kimi-k2-7": 262_144,
  "kimi-k3": 1_048_576,
  "gemini-3-8-flash": 1_048_576,
  "grok-4-5": 500_000,
  "grok-4-6": 500_000,
  // Live Devin catalog context_length, 2026-09-23:md.
  "grok-4-7": 500_000,
};

/** Native effort lanes of Cognition's own SWE families. */
const SWE_EFFORT_LANES: ReadonlyArray<readonly [family: string, lanes: readonly string[]]> = [
  ["swe-2-1", ["low", "medium", "high", "xhigh", "max"]],
  ["swe-2", ["medium", "high", "max"]],
];

/** Rank of a caller effort on the shared ladder; `ultra` is Max and no-reasoning spellings sit under Low. */
const SWE_EFFORT_RANK: Record<string, number> = {
  none: 0, off: 0, minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5, ultra: 5,
};
const SWE_LANE_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };

// Lane each family picks when nothing is asked for, matching the catalog's isFamilyDefault row (live
// 2026-11-25), and the lane its bare row actually is.
const SWE_DEFAULT_LANE: Record<string, string> = { "swe-2-1": "medium", "swe-2": "high" };
const SWE_BARE_ROW_LANE: Record<string, string> = { "swe-2-1": "low" };
/** Ultrafast is spelled as a trailing `-lightning` on the lane, never `-fast`. */
const SWE_FAST_SUFFIX = "lightning";

interface SweLaneId { family: string; lanes: readonly string[]; lane?: string; fast: boolean }

/** Read a SWE-2/SWE-2.1 id as family, optional lane and Ultrafast flag; undefined for anything else. */
function parseSweLaneId(modelId: string): SweLaneId | undefined {
  for (const [family, lanes] of SWE_EFFORT_LANES) {
    if (modelId !== family && !modelId.startsWith(`${family}-`)) continue;
    const tokens = modelId === family ? [] : modelId.slice(family.length + 1).split("-");
    const fast = tokens[tokens.length - 1] === SWE_FAST_SUFFIX;
    if (fast) tokens.pop();
    if (tokens.length > 1 || (tokens.length === 1 && !lanes.includes(tokens[0]!))) continue;
    return { family, lanes, ...(tokens[0] ? { lane: tokens[0] } : {}), fast };
  }
  return undefined;
}

// The family's default row for a bare SWE family id whose bare catalog row is a measured NON-default
// lane, e.g. `swe-2-1` (Low) → `swe-2-1-medium`.
export function sweFamilyDefaultUid(modelId: string): string | undefined {
  const parsed = parseSweLaneId(modelId);
  if (!parsed || parsed.lane || parsed.fast || !SWE_BARE_ROW_LANE[parsed.family]) return undefined;
  const lane = SWE_DEFAULT_LANE[parsed.family];
  return lane ? `${parsed.family}-${lane}` : undefined;
}

// Resolve an explicit effort onto a SWE lane, or undefined when this is not a SWE-2/SWE-2.1 id or the
// caller named no usable effort.
export function resolveSweLaneVariant(modelId: string, reasoningEffort?: string): string | undefined {
  const parsed = parseSweLaneId(modelId);
  if (!parsed) return undefined;
  const effort = reasoningEffort?.toLowerCase();
  const callerFast = effort === "fast";
  const rank = effort && !callerFast ? SWE_EFFORT_RANK[effort] : undefined;
  const fast = parsed.fast || callerFast;
  if (rank === undefined && !fast) return undefined;
  const { family, lanes } = parsed;
  const lane = rank !== undefined
    ? lanes.find((l) => SWE_LANE_RANK[l]! >= rank) ?? lanes[lanes.length - 1]!
    : parsed.lane ?? (parsed.fast ? SWE_BARE_ROW_LANE[family] : undefined) ?? SWE_DEFAULT_LANE[family] ?? lanes[0]!;
  return `${family}-${lane}${fast ? `-${SWE_FAST_SUFFIX}` : ""}`;
}

export function devinReasoningLog(requested: string | undefined, uid: string, catalog: CacheEntry | null): AdapterReasoningLog | undefined {
  if (!isNewReasoningLevel(requested)) return;
  const row = catalog?.byUid.get(uid);
  const swe = parseSweLaneId(uid);
  const effort = (row && devinFamilyDiagnosticEffortOf(row))
    ?? (swe && (swe.lane ?? SWE_BARE_ROW_LANE[swe.family]))
    ?? devinReasoningRungsOf(uid, true)[0];
  return effort ? { effectiveEffort: effort, wireField: "model", wireValue: uid } : { effectiveEffort: "default" };
}

/** Trailing tokens that the Cognition catalog appends as effort/variant suffixes. */
const EFFORT_TOKENS = new Set([
  "low", "medium", "high", "xhigh", "max", "none", "fast", "priority", "1m",
]);

/** Collapse an effort-suffixed UID to its base id (e.g. `gpt-5-6-sol-high` → `gpt-5-6-sol`). */
export function collapseDevinModelUid(uid: string): string {
  const parts = uid.split("-");
  while (parts.length > 1 && EFFORT_TOKENS.has(parts[parts.length - 1]!)) {
    parts.pop();
  }
  return parts.join("-");
}

/** The subset of catalog suffix tokens that are reasoning rungs. */
const REASONING_RUNG_TOKENS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** The reasoning rungs a catalog UID carries, in ladder order. */
function devinReasoningRungsOf(uid: string, includeMinimal = false): string[] {
  const parts = uid.split("-");
  const rungs: string[] = [];
  while (parts.length > 1) {
    const token = parts.pop()!;
    if (!EFFORT_TOKENS.has(token) && !(includeMinimal && token === "minimal")) break;
    if (REASONING_RUNG_TOKENS.has(token)) rungs.push(token);
  }
  return rungs;
}

/** Ladder order for display, matching the Codex rung order. */
const RUNG_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
function sortDevinRungs(rungs: Iterable<string>): string[] {
  return [...new Set(rungs)].sort((a, b) => RUNG_ORDER.indexOf(a) - RUNG_ORDER.indexOf(b));
}

/** Effort rungs a catalog family axis can name, in ladder order. */
const FAMILY_EFFORT_LADDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_AXES = ["Effort", "Reasoning Effort"];
const FAST_AXIS = "Fast Mode";
const LONG_CONTEXT_AXIS = "1M Context";
const THINKING_AXIS = "Thinking";

/** The picker id of a catalog family: its uid with dotted versions hyphenated, as the row uids spell it. */
export function devinFamilyBaseId(familyUid: string): string {
  return familyUid.replace(/\./g, "-");
}

function isEffortAxis(axis: string): boolean {
  return EFFORT_AXES.includes(axis);
}

/** The effort rung a family member sits on, read from its axis value name rather than its uid. */
function devinFamilyEffortOf(entry: ModelCatalogEntry): string | undefined {
  const axes = entry.familyAxes;
  if (!axes) return undefined;
  for (const axis of EFFORT_AXES) {
    const name = axes[axis]?.name?.toLowerCase();
    if (!name) continue;
    const rung = name === "no thinking" ? "none" : name;
    if (FAMILY_EFFORT_LADDER.includes(rung)) return rung;
  }
  return undefined;
}

function devinFamilyDiagnosticEffortOf(entry: ModelCatalogEntry): string | undefined {
  const axes = entry.familyAxes;
  if (!axes) return undefined;
  for (const axis of EFFORT_AXES) {
    const name = axes[axis]?.name?.toLowerCase();
    if (!name) continue;
    const rung = name === "no thinking" ? "none" : name;
    if (FAMILY_EFFORT_LADDER.includes(rung) || rung === "future") return rung;
  }
  return undefined;
}

const familyCache = new WeakMap<CacheEntry, Map<string, ModelCatalogEntry[]>>();

/** Group catalog rows by family, keyed by the family's picker id. */
export function devinFamiliesOf(catalog: CacheEntry): Map<string, ModelCatalogEntry[]> {
  let families = familyCache.get(catalog);
  if (families) return families;
  families = new Map();
  for (const entry of catalog.byUid.values()) {
    if (!entry.familyUid || !entry.familyAxes || entry.modelUid.startsWith("MODEL_")) continue;
    const base = devinFamilyBaseId(entry.familyUid);
    const members = families.get(base);
    if (members) members.push(entry);
    else families.set(base, [entry]);
  }
  familyCache.set(catalog, families);
  return families;
}

/** What a caller asked for, independent of how the catalog spells it. */
export interface DevinVariantRequest {
  effort?: string;
  fast?: boolean;
  longContext?: boolean;
}

function lexicallyLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

function effortIndex(rung: string | undefined): number {
  return rung === undefined ? -1 : FAMILY_EFFORT_LADDER.indexOf(rung);
}

function axisMismatchCount(
  axes: ModelCatalogEntry["familyAxes"],
  targets: Record<string, number>,
  baseline: number,
): number {
  let mismatches = baseline;
  for (const [axis, value] of Object.entries(axes ?? {})) {
    if (isEffortAxis(axis)) continue;
    const target = Object.hasOwn(targets, axis) ? targets[axis]! : 0;
    if (target !== 0) {
      if (value.order === target) mismatches--;
    } else if (value.order !== 0) mismatches++;
  }
  return mismatches;
}

// The member closest to `targets` on the non-effort axes, then the lowest rung at or above `effort`,
// falling back to the highest rung below it.
function closestMember(
  members: ModelCatalogEntry[],
  targets: Record<string, number>,
  effort: string | undefined,
): ModelCatalogEntry | undefined {
  const want = effortIndex(effort);
  // The baseline counts only `targets`, so scan it once: recomputing it per member
  // made a wide anchor (many exposed axes) quadratic in members x axes.
  let mismatchBaseline = 0;
  for (const order of Object.values(targets)) if (order !== 0) mismatchBaseline++;
  let best: ModelCatalogEntry | undefined;
  let bestScore: number[] | undefined;
  for (const member of members) {
    const axes = member.familyAxes ?? {};
    const mismatches = axisMismatchCount(axes, targets, mismatchBaseline);
    const have = effortIndex(devinFamilyEffortOf(member));
    const lowered = want > 0 && have < want ? 1 : 0;
    const distance = want < 0 ? 0
      : have < 0 ? 2 * FAMILY_EFFORT_LADDER.length
      : have >= want ? have - want : FAMILY_EFFORT_LADDER.length + (want - have);
    const score = [lowered, mismatches, distance, -have];
    if (!bestScore || lexicallyLess(score, bestScore)) {
      best = member;
      bestScore = score;
    }
  }
  return best;
}

/** Pick the family member for a request. */
export function selectDevinFamilyMember(
  members: ModelCatalogEntry[],
  request: DevinVariantRequest,
  anchor?: ModelCatalogEntry,
  options: { includeDisabled?: boolean } = {},
): ModelCatalogEntry | undefined {
  const base = anchor
    ?? members.find((m) => m.isFamilyDefault)
    ?? closestMember(members, {}, "medium");
  if (!base) return undefined;
  const targets = Object.fromEntries(Object.entries(base.familyAxes ?? {})
    .filter(([axis]) => !isEffortAxis(axis))
    .map(([axis, value]) => [axis, value.order]));
  if (request.fast) targets[FAST_AXIS] = 1;
  if (request.longContext) targets[LONG_CONTEXT_AXIS] = 1;
  // `none` means no reasoning. Families like Claude Sonnet 4.6 express that as
  // Thinking off rather than as an effort rung.
  if (request.effort === "none") targets[THINKING_AXIS] = 0;
  const enabled = options.includeDisabled ? members : members.filter((m) => !m.disabled);
  return closestMember(enabled.length > 0 ? enabled : members, targets, request.effort ?? devinFamilyEffortOf(base));
}

type DevinUsableModelsResult =
  | {
      ok: true;
      models: string[];
      contextWindows: Record<string, number>;
      efforts: Record<string, string[]>;
      /** Per base, the effort of the family's catalog default member, when it is on the ladder. */
      defaultEfforts: Record<string, string>;
      inputModalities: Record<string, string[]>;
    }
  | { ok: false; error: "auth" | "http" | "empty" | "unknown"; detail?: string };

/** Fetch the live model roster from Cognition's `GetCascadeModelConfigs` and collapse variants to base ids. */
export async function fetchDevinUsableModels(opts: {
  apiKey: string;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<DevinUsableModelsResult> {
  try {
    const host = (opts.baseUrl || DEFAULT_HOST).replace(/\/$/, "");
    const catalog = await getCachedCatalog(opts.apiKey, host, opts.signal);
    if (!catalog) return { ok: false, error: "empty" };
    const bases = new Set<string>();
    const contextWindows: Record<string, number> = {};
    // Effort rungs per base, recovered from the suffixes the collapse strips.
    const rungs = new Map<string, Set<string>>();
    // supportsImages votes per base; only rows that asserted field #5 vote.
    const imageVotes = new Map<string, { sawTrue: boolean; sawFalse: boolean }>();
    for (const entry of catalog.byUid.values()) {
      if (entry.disabled) continue;
      // Skip internal enum constants (e.g. MODEL_GPT_5_2_LOW, MODEL_PRIVATE_*).
      // Real chat model UIDs are lowercase dashed strings (swe-1-7, gpt-5-6-sol).
      if (entry.modelUid.startsWith("MODEL_")) continue;
      const family = entry.familyUid && entry.familyAxes ? devinFamilyBaseId(entry.familyUid) : undefined;
      const base = family ?? collapseDevinModelUid(entry.modelUid);
      bases.add(base);
      const familyRung = family ? devinFamilyEffortOf(entry) : undefined;
      const found = family
        ? (familyRung && REASONING_RUNG_TOKENS.has(familyRung) ? [familyRung] : [])
        : devinReasoningRungsOf(entry.modelUid);
      if (found.length > 0) {
        let set = rungs.get(base);
        if (!set) { set = new Set(); rungs.set(base, set); }
        for (const rung of found) set.add(rung);
      }
      if (entry.contextWindow && entry.contextWindow > 0) {
        // Variants of one base can disagree: the opt-in `-1m` rows report a larger window than the plain
        // row of the same base, and both collapse here because `1m` is an effort token.
        const seen = contextWindows[base];
        contextWindows[base] = seen === undefined ? entry.contextWindow : Math.min(seen, entry.contextWindow);
      }
      if (entry.supportsImages !== undefined) {
        let votes = imageVotes.get(base);
        if (!votes) {
          votes = { sawTrue: false, sawFalse: false };
          imageVotes.set(base, votes);
        }
        if (entry.supportsImages) votes.sawTrue = true;
        else votes.sawFalse = true;
      }
    }
    if (bases.size === 0) return { ok: false, error: "empty" };
    const efforts: Record<string, string[]> = {};
    for (const [base, set] of rungs) {
      // A single rung is not a choice, so it is not a control. Advertising one
      // would draw a picker whose only option is the value already in effect.
      if (set.size > 1) efforts[base] = sortDevinRungs(set);
    }
    const defaultEfforts: Record<string, string> = {};
    for (const [base, members] of devinFamiliesOf(catalog)) {
      if (!members.some((member) => member.isFamilyDefault)) continue;
      const selected = selectDevinFamilyMember(members, {});
      const rung = selected && devinFamilyEffortOf(selected);
      if (rung && efforts[base]?.includes(rung)) defaultEfforts[base] = rung;
    }
    // supportsImages arrives tri-state per catalog row, so the collapse votes: a row that never asserted
    // field #5 abstains, which keeps an unsuffixed unknown row from poisoning a base whose effort
    // variants were measured image-capable.
    const inputModalities: Record<string, string[]> = {};
    for (const [base, votes] of imageVotes) {
      if (votes.sawTrue && votes.sawFalse) continue;
      inputModalities[base] = votes.sawTrue ? ["text", "image"] : ["text"];
    }
    return { ok: true, models: [...bases].sort(), contextWindows, efforts, defaultEfforts, inputModalities };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/unauth|401|invalid token|login/i.test(message)) return { ok: false, error: "auth", detail: message };
    return { ok: false, error: "unknown", detail: message };
  }
}
