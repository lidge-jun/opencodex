import { wrapAutoCompactionGpt6LunaErrorResponse } from "./auto-compaction-error";
import type { OcxConfig } from "../../types";
import { routeConcreteModel, type RouteResult } from "../../router";
import { resolveComboId } from "../../combos/identifiers";
import { resolvePolicyProfileId } from "../../routing/profile";
import { parseSyntheticRowId } from "../fast-row";
import { recallComboForLane } from "./combo-session-recall";
import { sessionLaneIdFromRequest } from "../request-log-conversation";
import {
  autoCompactionAbortResponse,
  resolveCompactionRoutingPlan,
  type AutoCompactionAbortInfo,
} from "./gpt-compaction-routing";

export { autoCompactionAbortResponse, wrapAutoCompactionGpt6LunaErrorResponse };

/** `sourceModel` is the conversation's own selector before the rewrite. */
export interface CompactionRoutingOverride {
  sourceModel: string;
  /** Combo the lane remembers for a bare `sourceModel` (#3891); the conversation resumes there, not on the bare route. */
  sourceCombo?: string;
  /** Combo the configured override resolves to; its children route concretely but stay portable. */
  targetCombo?: string;
  /** Exclude Antigravity (`agy-acp`) targets from combo selection during automatic compaction. */
  excludeAgyTargets?: boolean;
  /** True when automatic compaction fell back from `agy-acp` to dedicated `openai/gpt-6-luna`. */
  autoGptFallback?: boolean;
  /** Set when dedicated `openai/gpt-6-luna` auto-compaction cannot run and manual `/compact` is required. */
  autoCompactionAbort?: AutoCompactionAbortInfo;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export interface CompactionRoutingOverrideOptions {
  /** Responses accepts remote triggers or opted-in local checkpoints; compact carries neither. */
  endpoint?: "responses" | "compact";
  transport?: "websocket";
  ownerPrincipal?: string;
  autoCompactionHttpTurn?: boolean;
}

export function applyCompactionRoutingOverride(
  body: unknown,
  headers: Headers,
  config: OcxConfig,
  options: CompactionRoutingOverrideOptions = {},
): CompactionRoutingOverride | null {
  return resolveCompactionRoutingPlan(body, headers, config, options);
}

/**
 * The override a hard-lock side reroute carries for a compaction it moved to the session's
 * routed model, so identity, ciphertext and credential handling take the existing
 * cross-provider compaction path. A compactionRouting rewrite that already ran keeps its
 * original source and source combo; otherwise the source is the request's own selector with
 * the lane's recalled combo (#3891), derived exactly as applyCompactionRoutingOverride does.
 */
export function compactionRerouteOverride(
  config: OcxConfig,
  headers: Headers,
  prior: CompactionRoutingOverride | null | undefined,
  sourceModel: string,
  targetModel: string,
): CompactionRoutingOverride {
  const targetCombo = resolveComboId(config, targetModel) ?? undefined;
  const sourceCombo = prior ? prior.sourceCombo
    : recallComboForLane(config, sessionLaneIdFromRequest(headers), sourceSelectorOf(config, sourceModel));
  return {
    sourceModel: prior ? prior.sourceModel : sourceModel,
    ...(sourceCombo ? { sourceCombo } : {}),
    ...(targetCombo ? { targetCombo } : {}),
    ...(prior?.excludeAgyTargets ? { excludeAgyTargets: true } : {}),
    ...(prior?.autoGptFallback ? { autoGptFallback: true } : {}),
  };
}

/**
 * The selector a synthetic-row grammar actually routed on. `--fast`/`--effort` suffixes are
 * decoration applied at ingress; identity checks must see the base id or a decorated
 * virtual selector (`alias--fast`) slips past them.
 */
function sourceSelectorOf(config: OcxConfig, sourceModel: string): string {
  const { fastRow, effortRow } = parseSyntheticRowId(sourceModel, config);
  return fastRow?.baseId ?? effortRow?.baseId ?? sourceModel;
}

/** Same provider identity keeps caller auth and may use native compact; its ciphertext replays only there. */
export function compactionRoutingKeepsProviderIdentity(
  config: OcxConfig,
  override: CompactionRoutingOverride,
  route: RouteResult,
): boolean {
  // `sourceModel` is the selector as the client sent it, so a synthetic `--fast` or
  // effort suffix can still be attached. The base id is what the conversation routed on,
  // and only the base can match the combo/policy guards below.
  const sourceSelector = sourceSelectorOf(config, override.sourceModel);
  if (route.combo || override.sourceCombo || override.targetCombo || resolveComboId(config, sourceSelector)) return false;
  // A policy selector does not identify one stable serving backend: its route depends on
  // request evidence and live candidate state that this post-rewrite check no longer has.
  // Treat it as crossing identity rather than reconstructing it through concrete routing,
  // which deliberately bypasses policy evaluation and may fall through to defaultProvider.
  if (resolvePolicyProfileId(config, sourceSelector) !== null) return false;
  let source: RouteResult;
  try {
    source = routeConcreteModel(config, sourceSelector);
  } catch {
    return false;
  }
  // The default-provider branch is where every unrecognized selector lands — including a
  // policy/combo alias that was renamed or deleted since the conversation began. Such a
  // selector cannot prove which backend served it, so it can never match an identity.
  if (source.routeReason === "default-provider") return false;
  return source.providerName === route.providerName
    && source.codexAccountMode === route.codexAccountMode
    && source.codexAccountNamespace === route.codexAccountNamespace;
}
