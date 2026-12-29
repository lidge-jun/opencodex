import { createHash } from "node:crypto";
import { composeCursorClaudeWireId, normalizeCursorClaudeId, type NormalizedCursorClaudeId } from "./claude-id";
import { CURSOR_CAPABILITIES, clampCursorEffortLevel, type CursorVariantKind, type CursorVariantSpec } from "./catalog-capabilities";

export { CURSOR_CAPABILITIES, type CursorCapability, type CursorThinkingOrder, type CursorVariantKind, type CursorVariantSpec } from "./catalog-capabilities";

const LEVEL_TOKENS = ["extra-high", "minimal", "low", "medium", "high", "xhigh", "max", "none"] as const;

export interface ParsedCursorVariantId {
  readonly baseId: string;
  readonly kind: CursorVariantKind;
  readonly level?: string;
  /** True for synthetic big-context marker ids (`<base>-1m`). */
  readonly ultra: boolean;
  /** True when the id resolved through the capability table (else passthrough). */
  readonly known: boolean;
}

function stripLevelSuffix(id: string): { stem: string; level?: string } {
  // Prefer the parse whose stem is a KNOWN capability, and among known stems the longest one:
  // "gpt-5.5-extra-high" must parse as gpt-5.5-extra + high, not gpt-5.5 + extra-high.
  let fallback: { stem: string; level?: string } | undefined;
  let best: { stem: string; level?: string } | undefined;
  for (const token of LEVEL_TOKENS) {
    if (!id.endsWith(`-${token}`)) continue;
    const candidate = { stem: id.slice(0, -(token.length + 1)), level: token };
    fallback ??= candidate;
    if (CURSOR_CAPABILITIES[candidate.stem] && (best === undefined || candidate.stem.length > best.stem.length)) {
      best = candidate;
    }
  }
  return best ?? fallback ?? { stem: id };
}

// Real wire ids that merely END in "-1m" — served verbatim by Cursor, never synthetic ultra markers.
const REAL_1M_WIRE_IDS: ReadonlySet<string> = new Set(["claude-4-sonnet-1m"]);

function normalizeCursorClaudeVariantOrFlat(raw: string): NormalizedCursorClaudeId | undefined {
  const direct = normalizeCursorClaudeId(raw);
  if (direct) return direct;
  const plain = stripLevelSuffix(raw.trim().toLowerCase());
  if (plain.level === undefined) return undefined;
  const base = normalizeCursorClaudeId(plain.stem);
  if (!base || base.thinking || base.fast || base.level !== undefined) return undefined;
  return { ...base, level: plain.level };
}

/** Parse any cursor-facing id (picker slug tail, legacy variant id, or wire id) into its base + dimensions. */
export function parseCursorVariantId(rawId: string): ParsedCursorVariantId {
  const id = rawId.trim();
  if (REAL_1M_WIRE_IDS.has(id)) {
    return { baseId: id, kind: "regular", ultra: false, known: false };
  }
  const claude = normalizeCursorClaudeVariantOrFlat(id);
  if (claude && CURSOR_CAPABILITIES[claude.canonicalBaseId]) {
    const explicitVariant = claude.thinking || claude.fast || claude.level !== undefined;
    return {
      baseId: claude.canonicalBaseId,
      kind: explicitVariant
        ? claude.thinking ? (claude.fast ? "thinkingFast" : "thinking") : claude.fast ? "fast" : "regular"
        : defaultKindFor(claude.canonicalBaseId),
      ...(claude.level ? { level: claude.level } : {}),
      ultra: false,
      known: true,
    };
  }
  if (CURSOR_CAPABILITIES[id]) {
    return { baseId: id, kind: defaultKindFor(id), ultra: false, known: true };
  }
  if (id.startsWith("cursor-")) {
    const inner = parseCursorVariantId(id.slice("cursor-".length));
    if (inner.known) return inner;
  }
  if (id.endsWith("-1m")) {
    const baseId = id.slice(0, -"-1m".length);
    if (CURSOR_CAPABILITIES[baseId]) {
      return { baseId, kind: "regular", ultra: true, known: true };
    }
  }
  let stem = id;
  let fast = false;
  if (stem.endsWith("-fast")) {
    fast = true;
    stem = stem.slice(0, -"-fast".length);
  }
  const thinkingAt = stem.lastIndexOf("-thinking-");
  const thinkingBase = thinkingAt < 0 ? "" : stem.slice(0, thinkingAt);
  const thinkingLevel = thinkingAt < 0 ? "" : stem.slice(thinkingAt + "-thinking-".length);
  if (/^[a-z-]+$/.test(thinkingLevel) && CURSOR_CAPABILITIES[thinkingBase] && (LEVEL_TOKENS as readonly string[]).includes(thinkingLevel)) {
    return finishParse(thinkingBase, true, fast, thinkingLevel);
  }
  const levelThinking = stem.endsWith("-thinking") ? stripLevelSuffix(stem.slice(0, -"-thinking".length)) : undefined;
  if (levelThinking && CURSOR_CAPABILITIES[levelThinking.stem]) {
    return finishParse(levelThinking.stem, true, fast, levelThinking.level);
  }
  if (stem.endsWith("-thinking") && CURSOR_CAPABILITIES[stem.slice(0, -"-thinking".length)]) {
    return finishParse(stem.slice(0, -"-thinking".length), true, fast, undefined);
  }
  const plain = stripLevelSuffix(stem);
  if (plain.level !== undefined && CURSOR_CAPABILITIES[plain.stem]) {
    return finishParse(plain.stem, false, fast, plain.level);
  }
  if (fast && CURSOR_CAPABILITIES[stem]) {
    return finishParse(stem, false, true, undefined);
  }
  return { baseId: id, kind: "regular", ultra: false, known: false };
}

function finishParse(baseId: string, thinking: boolean, fast: boolean, level: string | undefined): ParsedCursorVariantId {
  const kind: CursorVariantKind = thinking ? (fast ? "thinkingFast" : "thinking") : fast ? "fast" : "regular";
  return { baseId, kind, ...(level !== undefined ? { level } : {}), ultra: false, known: true };
}

function defaultKindFor(baseId: string): CursorVariantKind {
  return CURSOR_CAPABILITIES[baseId]?.defaultVariant ?? "regular";
}

/** Promote a variant to its fast sibling when the base declares one, else leave it alone. */
export function upgradeToFast(baseId: string, kind: CursorVariantKind): CursorVariantKind {
  const variants = CURSOR_CAPABILITIES[baseId]?.variants;
  if (!variants) return kind;
  if (kind === "thinking" || kind === "thinkingFast") {
    return variants.thinkingFast ? "thinkingFast" : kind;
  }
  return variants.fast ? "fast" : kind;
}

/** Bases whose capability declares a fast or thinking-fast variant. */
export function cursorFastCapableBases(): string[] {
  return Object.entries(CURSOR_CAPABILITIES)
    .filter(([, capability]) => capability.variants.fast !== undefined
      || capability.variants.thinkingFast !== undefined)
    .map(([baseId]) => baseId);
}

/** The id to LIST for a base when the global fast switch is on, for clients that have no Fast toggle of their own. */
export function cursorFastIdFor(baseId: string): string | undefined {
  const capability = CURSOR_CAPABILITIES[baseId];
  if (!capability) return undefined;
  const kind = upgradeToFast(baseId, capability.defaultVariant);
  if (kind === "thinkingFast") return `${baseId}-thinking-fast`;
  if (kind === "fast") return `${baseId}-fast`;
  return undefined;
}

/** Pick this variant's effort rung for a Codex reasoning label: literal-first, else rank clamp. */
export function cursorVariantEffort(spec: CursorVariantSpec, reasoning: string | undefined): string | undefined {
  return clampCursorEffortLevel(spec.levels, reasoning);
}

export interface CursorResolvedSelection {
  /** Flattened wire id for AgentService/Run (with any required cursor- prefix). */
  readonly wireId: string;
  /** Canonical prefix-free id for discovery/catalog comparison. */
  readonly canonicalId: string;
  /** True when the request should raise the Max Mode wire flag (evidence-gated). */
  readonly maxMode: boolean;
  readonly known: boolean;
}

type CursorLiveClaudeWireIdentity = Pick<NormalizedCursorClaudeId, "sourceBaseId" | "spelling">;

function composeWireId(
  baseId: string,
  kind: CursorVariantKind,
  effort: string | undefined,
  claudeIdentity?: CursorLiveClaudeWireIdentity,
): string {
  const capability = CURSOR_CAPABILITIES[baseId];
  const spec = capability?.variants[kind];
  if (!capability || !spec) return baseId;
  const thinking = kind === "thinking" || kind === "thinkingFast";
  const fast = kind === "fast" || kind === "thinkingFast";
  if (claudeIdentity) {
    return composeCursorClaudeWireId(claudeIdentity, {
      thinking,
      fast,
      effort,
      bareThinking: spec.order === "bare",
    });
  }
  if (thinking) {
    const order = spec.order ?? "thinking-then-effort";
    if (order === "bare" || effort === undefined) return `${baseId}-thinking`;
    if (order === "effort-then-thinking") return `${baseId}-${effort}-thinking`;
    return fast ? `${baseId}-thinking-${effort}-fast` : `${baseId}-thinking-${effort}`;
  }
  if (effort === undefined) return fast ? `${baseId}-fast` : baseId;
  return fast ? `${baseId}-${effort}-fast` : `${baseId}-${effort}`;
}

/** Resolve any picked cursor id + Codex reasoning effort to the wire identity. */
export function resolveCursorSelection(
  pickedId: string,
  reasoning: string | undefined,
  liveMaxModeIds?: ReadonlySet<string>,
  options: { fast?: boolean; liveRosterScope?: string } = {},
): CursorResolvedSelection {
  const parsed = parseCursorVariantId(pickedId);
  if (!parsed.known) {
    return { wireId: pickedId, canonicalId: pickedId, maxMode: false, known: false };
  }
  const capability = CURSOR_CAPABILITIES[parsed.baseId]!;
  const kind = options.fast === true ? upgradeToFast(parsed.baseId, parsed.kind) : parsed.kind;
  const spec = capability.variants[kind] ?? capability.variants.regular;
  if (!spec) {
    return { wireId: parsed.baseId, canonicalId: parsed.baseId, maxMode: false, known: true };
  }
  const effort = cursorVariantEffort(spec, parsed.level ?? reasoning);
  const requestedClaude = normalizeCursorClaudeVariantOrFlat(pickedId);
  const scopedClaudeIdentities = options.liveRosterScope
    ? liveCursorClaudeWireIdentitiesByScope.get(options.liveRosterScope)
    : liveCursorClaudeWireIdentities;
  const claudeIdentity = scopedClaudeIdentities?.get(parsed.baseId)
    ?? (requestedClaude
      ? { sourceBaseId: requestedClaude.sourceBaseId, spelling: requestedClaude.spelling }
      : undefined);
  const canonicalId = composeWireId(parsed.baseId, kind, effort, claudeIdentity);
  const wireId = capability.wirePrefix && kind === "regular"
    ? `${capability.wirePrefix}${canonicalId}`
    : canonicalId;
  const ultraRequested = parsed.ultra || reasoning?.toLowerCase() === "ultra";
  const evidence = liveMaxModeIds
    ?? (options.liveRosterScope ? liveCursorMaxModeBasesByScope.get(options.liveRosterScope) : undefined)
    ?? liveCursorMaxModeBases;
  const maxModeArmed = capability.maxModeVerified === true || evidence.has(parsed.baseId);
  return { wireId, canonicalId, maxMode: ultraRequested && maxModeArmed, known: true };
}

/** Live Max-Mode evidence (GetUsableModels maxModeModels). */
let liveCursorMaxModeBases: ReadonlySet<string> = new Set();
let liveCursorClaudeWireIdentities: ReadonlyMap<string, CursorLiveClaudeWireIdentity> = new Map();
const liveCursorMaxModeBasesByScope = new Map<string, ReadonlySet<string>>();
const liveCursorClaudeWireIdentitiesByScope = new Map<string, ReadonlyMap<string, CursorLiveClaudeWireIdentity>>();
const liveCursorRosterScopesByProvider = new Map<string, Set<string>>();

/** Non-secret key binding live roster evidence to one upstream destination and credential. */
export function cursorLiveRosterScope(baseUrl: string | undefined, credential: string): string {
  const destination = (baseUrl?.trim().replace(/\/+$/, "") || "https://api2.cursor.sh");
  return createHash("sha256")
    .update("ocx:cursor:live-roster\0")
    .update(destination)
    .update("\0")
    .update(credential)
    .digest("hex");
}

export function recordLiveCursorClaudeModels(liveIds: readonly string[], scope?: { provider: string; key: string }): void {
  const next = new Map<string, CursorLiveClaudeWireIdentity>();
  for (const rawId of liveIds) {
    const n = normalizeCursorClaudeVariantOrFlat(rawId.startsWith("cursor-") ? rawId.slice(7) : rawId);
    if (!n || !CURSOR_CAPABILITIES[n.canonicalBaseId]) continue;
    if (!next.has(n.canonicalBaseId)) next.set(n.canonicalBaseId, { sourceBaseId: n.sourceBaseId, spelling: n.spelling });
  }
  if (scope) {
    liveCursorClaudeWireIdentitiesByScope.set(scope.key, next);
    const scopes = liveCursorRosterScopesByProvider.get(scope.provider) ?? new Set<string>();
    scopes.add(scope.key);
    liveCursorRosterScopesByProvider.set(scope.provider, scopes);
  } else {
    liveCursorClaudeWireIdentities = next;
  }
}

export function liveCursorClaudeWireIdentitiesForTests(): ReadonlyMap<string, CursorLiveClaudeWireIdentity> {
  return liveCursorClaudeWireIdentities;
}

export function resetLiveCursorClaudeWireIdentitiesForTests(): void {
  liveCursorClaudeWireIdentities = new Map();
  liveCursorClaudeWireIdentitiesByScope.clear();
  liveCursorRosterScopesByProvider.clear();
}

export function recordLiveCursorMaxModeModels(liveIds: readonly string[], scope?: { provider: string; key: string }): void {
  const bases = new Set<string>();
  for (const id of liveIds) {
    const parsed = parseCursorVariantId(id);
    if (parsed.known) bases.add(parsed.baseId);
  }
  if (scope) liveCursorMaxModeBasesByScope.set(scope.key, bases);
  else liveCursorMaxModeBases = bases;
}

export function clearLiveCursorRosterState(provider?: string): void {
  if (!provider) {
    liveCursorClaudeWireIdentitiesByScope.clear();
    liveCursorMaxModeBasesByScope.clear();
    liveCursorRosterScopesByProvider.clear();
    return;
  }
  for (const scope of liveCursorRosterScopesByProvider.get(provider) ?? []) {
    liveCursorClaudeWireIdentitiesByScope.delete(scope);
    liveCursorMaxModeBasesByScope.delete(scope);
  }
  liveCursorRosterScopesByProvider.delete(provider);
}

export function liveCursorMaxModeBasesForTests(): ReadonlySet<string> {
  return liveCursorMaxModeBases;
}

export interface CursorUmbrellaRow {
  readonly id: string;
  readonly displayName: string;
  readonly efforts: readonly string[];
  readonly window: number;
  /** Max Mode evidence present: the ultra rung maps to maxMode on the wire. */
  readonly maxModeVerified: boolean;
}

/**
 * Grok Fast keeps the parameterized wire shape (base id + effort/fast parameters) rather than a
 * flattened -fast id — current Cursor clients send it that way and the flat form is rejected.
 */
export function cursorGrokFastSelection(
  pickedId: string,
  reasoning: string | undefined,
  fast?: boolean,
): { wireBaseId: string; effort: string } | undefined {
  const parsed = parseCursorVariantId(pickedId);
  const kind = fast === true ? upgradeToFast(parsed.baseId, parsed.kind) : parsed.kind;
  if (!parsed.known || kind !== "fast") return undefined;
  const capability = CURSOR_CAPABILITIES[parsed.baseId];
  if (capability?.wirePrefix !== "cursor-") return undefined;
  const spec = capability.variants.fast;
  if (!spec) return undefined;
  const effort = cursorVariantEffort(spec, parsed.level ?? reasoning);
  if (effort === undefined) return undefined;
  return { wireBaseId: parsed.baseId, effort };
}

/** The umbrella picker rows: one per base whose default variant is selectable. */
export function cursorUmbrellaRows(): CursorUmbrellaRow[] {
  const rows: CursorUmbrellaRow[] = [];
  for (const [baseId, capability] of Object.entries(CURSOR_CAPABILITIES)) {
    const spec = capability.variants[capability.defaultVariant];
    if (!spec || spec.quarantined) continue;
    rows.push({
      id: baseId,
      displayName: capability.displayName,
      efforts: spec.levels,
      window: capability.window,
      maxModeVerified: capability.maxModeVerified === true,
    });
  }
  return rows;
}
