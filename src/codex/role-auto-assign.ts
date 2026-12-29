import { SIZING_TIERS, type RoleSizingOutcome, type SizingDomain, type SizingEffort, type SizingTier } from "./role-sizing";
import { isOlderInFamily, modelFamily } from "./model-family";
import { CODEX_REASONING_LEVELS } from "../reasoning-effort";

export type RoleTierMapping = Partial<Record<SizingTier, readonly string[]>>;

export interface RoleModelCandidate {
  readonly model: string;
  /** Input plus output USD per 1M tokens, or null when no price is known. */
  readonly unitPrice: number | null;
  readonly efforts: readonly string[];
  readonly defaultEffort?: string;
}

export interface ClassifiedCandidate extends RoleModelCandidate {
  readonly tier: SizingTier | null;
  readonly tierSource: "mapping" | "measured" | "family" | "price" | null;
  /** The measured score the tier came from, or null when it came from elsewhere. */
  readonly score: number | null;
}

const LADDER_ORDER = ["none", "minimal", ...CODEX_REASONING_LEVELS.map(level => level.effort)];

export function effortLadder(efforts: readonly string[]): string[] {
  return [...new Set(efforts)]
    .filter(effort => LADDER_ORDER.includes(effort))
    .sort((a, b) => LADDER_ORDER.indexOf(a) - LADDER_ORDER.indexOf(b));
}

export function mapEffortToLevel(intent: SizingEffort, efforts: readonly string[], defaultEffort?: string): string | null {
  const ladder = effortLadder(efforts);
  if (ladder.length === 0) return null;
  const top = ladder.length - 1;
  const measured = defaultEffort !== undefined && ladder.includes(defaultEffort)
    ? ladder.indexOf(defaultEffort)
    : Math.floor(top / 2);
  switch (intent) {
    case "glance": return ladder[0]!;
    case "measured": return ladder[measured]!;
    case "thorough": return ladder[Math.min(measured + 1, top)]!;
    case "exhaustive": return ladder[top]!;
  }
}

function tierByRank<T>(ranked: readonly T[]): Map<T, SizingTier> {
  const top = SIZING_TIERS.length - 1;
  return new Map(ranked.map((item, rank) => [item, SIZING_TIERS[ranked.length < SIZING_TIERS.length
    ? top - (ranked.length - 1 - rank)
    : Math.round((rank * top) / (ranked.length - 1))]!]));
}

export function classifyRoleModelCandidates(
  candidates: readonly RoleModelCandidate[],
  mapping: RoleTierMapping = {},
  measured: ReadonlyMap<string, number> = new Map(),
): ClassifiedCandidate[] {
  const mapped = new Map<string, SizingTier>();
  for (const tier of SIZING_TIERS) {
    for (const model of mapping[tier] ?? []) if (!mapped.has(model)) mapped.set(model, tier);
  }
  const unmapped = candidates.filter(candidate => !mapped.has(candidate.model));
  const scored = unmapped.filter(candidate => measured.has(candidate.model));
  const scoreTiers = tierByRank([...new Set(scored.map(candidate => measured.get(candidate.model)!))].sort((a, b) => a - b));
  const byScore = scored.length >= 2
    ? new Map(scored.map(candidate => [candidate.model, scoreTiers.get(measured.get(candidate.model)!)!] as const))
    : new Map<string, SizingTier>();
  const byPrice = byScore.size > 0
    ? new Map<string, SizingTier>()
    : tierByRank(unmapped
      .map((candidate, order) => ({ candidate, order }))
      .filter(({ candidate }) => candidate.unitPrice !== null)
      .sort((a, b) => a.candidate.unitPrice! - b.candidate.unitPrice! || a.order - b.order)
      .map(({ candidate }) => candidate.model));
  const byFamily = byScore.size > 0 ? new Map<string, SizingTier>() : tierByFamily(candidates);
  return candidates.map((candidate): ClassifiedCandidate => {
    const fromMapping = mapped.get(candidate.model);
    if (fromMapping) return { ...candidate, tier: fromMapping, tierSource: "mapping", score: null };
    const fromScore = byScore.get(candidate.model);
    if (fromScore) return { ...candidate, tier: fromScore, tierSource: "measured", score: measured.get(candidate.model)! };
    const fromFamily = byFamily.get(candidate.model);
    if (fromFamily) return { ...candidate, tier: fromFamily, tierSource: "family", score: null };
    const fromPrice = byPrice.get(candidate.model);
    return fromPrice
      ? { ...candidate, tier: fromPrice, tierSource: "price", score: null }
      : { ...candidate, tier: null, tierSource: null, score: null };
  });
}

function tierByFamily(candidates: readonly RoleModelCandidate[]): Map<string, SizingTier> {
  const known = candidates.flatMap(({ model }) => {
    const family = modelFamily(model);
    return family ? [{ model, family }] : [];
  });
  const newestMajor = new Map<string, number>();
  for (const { family: { series, version: [major = 0] } } of known) {
    newestMajor.set(series, Math.max(major, newestMajor.get(series) ?? 0));
  }
  return new Map(known.map(({ model, family: { series, tier, version: [major = 0] } }) => {
    const behind = major < (newestMajor.get(series) ?? 0) ? 1 : 0;
    return [model, SIZING_TIERS[Math.max(0, SIZING_TIERS.indexOf(tier) - behind)]];
  }));
}

function familyTiered(classified: readonly ClassifiedCandidate[]) {
  return classified.flatMap(({ model, tierSource, unitPrice }) => {
    const family = tierSource === "family" ? modelFamily(model) : null;
    return family ? [{ model, family, unitPrice }] : [];
  });
}

/** Family models for which a newer version of the same family costs no more. */
function supersededModels(classified: readonly ClassifiedCandidate[]): Set<string> {
  const known = familyTiered(classified);
  return new Set(known
    .filter(entry => known.some(other => isOlderInFamily(entry.family, other.family)
      && other.unitPrice !== null && entry.unitPrice !== null && other.unitPrice <= entry.unitPrice))
    .map(entry => entry.model));
}

export function cheapestSufficientCandidate(
  classified: readonly ClassifiedCandidate[],
  tier: SizingTier,
  current: string | null = null,
): ClassifiedCandidate | null {
  const need = SIZING_TIERS.indexOf(tier);
  const superseded = supersededModels(classified);
  const ranked = classified
    .map((candidate, order) => ({ candidate, order, rank: candidate.tier ? SIZING_TIERS.indexOf(candidate.tier) : -1 }))
    .filter(entry => entry.rank >= need && !superseded.has(entry.candidate.model))
    .sort((a, b) => a.rank - b.rank
      || Number(a.candidate.tierSource === "price") - Number(b.candidate.tierSource === "price")
      || (a.candidate.unitPrice ?? Infinity) - (b.candidate.unitPrice ?? Infinity)
      || (b.candidate.score ?? -Infinity) - (a.candidate.score ?? -Infinity)
      || Number(b.candidate.model === current) - Number(a.candidate.model === current)
      || a.order - b.order);
  return ranked[0]?.candidate ?? null;
}

export interface RoleProposalInput {
  readonly role: string;
  readonly model: string | null;
  readonly effort: string | null;
}

export type RoleProposal = RoleProposalInput & (
  | {
    readonly status: "proposed" | "unassigned";
    readonly tier: SizingTier;
    readonly effortIntent: SizingEffort;
    readonly domain: SizingDomain;
    readonly rationale: string;
    readonly moveUpIf: string;
    readonly moveDownIf: string;
    readonly proposedModel: string | null;
    /** Where the picked model's tier came from: a user mapping, a measured score, its family, or price rank. */
    readonly tierSource: ClassifiedCandidate["tierSource"];
    /** The sized effort on the picked model's ladder; null only when that model has no ladder. */
    readonly proposedEffort: string | null;
    readonly reason: string | null;
  }
  | { readonly status: "unsized"; readonly reason: string }
);

export function buildRoleProposals(
  roles: readonly RoleProposalInput[],
  sizing: ReadonlyMap<string, RoleSizingOutcome>,
  classified: readonly ClassifiedCandidate[],
  classifiedByDomain: ReadonlyMap<SizingDomain, readonly ClassifiedCandidate[]> = new Map(),
): RoleProposal[] {
  return roles.map(role => {
    const outcome = sizing.get(role.role) ?? { unsized: "the role was not sized" };
    if ("unsized" in outcome) return { ...role, status: "unsized", reason: outcome.unsized };
    const { tier, effort, domain, rationale, moveUpIf, moveDownIf } = outcome.sizing;
    const pick = cheapestSufficientCandidate(classifiedByDomain.get(domain) ?? classified, tier, role.model);
    const sized = { ...role, tier, effortIntent: effort, domain, rationale, moveUpIf, moveDownIf };
    if (!pick) {
      return {
        ...sized,
        status: "unassigned",
        proposedModel: null,
        tierSource: null,
        proposedEffort: null,
        reason: `no available model is classified ${tier} or above`,
      };
    }
    const proposedEffort = mapEffortToLevel(effort, pick.efforts, pick.defaultEffort);
    return { ...sized, status: "proposed", proposedModel: pick.model, tierSource: pick.tierSource, proposedEffort, reason: null };
  });
}

export interface RecommendationInput {
  /** Standing roles, or one piece of delegated work, each with the model and effort it has now. */
  readonly tasks: readonly RoleProposalInput[];
  readonly sizing: ReadonlyMap<string, RoleSizingOutcome>;
  readonly candidates: readonly RoleModelCandidate[];
  readonly mapping?: RoleTierMapping;
  readonly measuredByDomain?: ReadonlyMap<SizingDomain, ReadonlyMap<string, number>>;
}

export interface Recommendation {
  readonly proposals: readonly RoleProposal[];
  /** Tiers without measured scores, which apply to every domain absent from classifiedByDomain. */
  readonly classified: readonly ClassifiedCandidate[];
  readonly classifiedByDomain: ReadonlyMap<SizingDomain, readonly ClassifiedCandidate[]>;
}

export function recommendModels({ tasks, sizing, candidates, mapping, measuredByDomain = new Map() }: RecommendationInput): Recommendation {
  const classified = classifyRoleModelCandidates(candidates, mapping);
  const classifiedByDomain = new Map([...measuredByDomain].map(([domain, scores]) =>
    [domain, classifyRoleModelCandidates(candidates, mapping, scores)] as const));
  return { proposals: buildRoleProposals(tasks, sizing, classified, classifiedByDomain), classified, classifiedByDomain };
}
