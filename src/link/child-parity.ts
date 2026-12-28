/**
 * What a Remote Link Child tells its Home about the last settings apply (OCX-6).
 *
 * The Child knows when it last applied the Home's Codex settings, which digest it applied and when
 * its runtime started; the Home knows none of it. The Child reports these facts over the link
 * (`POST` to {@link LINK_CHILD_PARITY_PATH}, admitted by its link key) and the Home shows them on
 * each link row of `GET /api/link/status` (`lastApplyAt`, `runtimeStartedAt`,
 * `appliedCodexSettingsDigest`), so a peer can compare apply time with runtime start, and the
 * applied digest with the Home's own, without reading the Child.
 *
 * Display only. A report never admits, routes or changes anything on the Home, carries no setting
 * value, and lives in memory: a Home restart forgets it until the Child's next report (at most a
 * minute later).
 */
import { CODEX_SETTINGS_DIGEST_PATTERN } from "./codex-settings";
import { CODEX_ROUTING_DIGEST_PATTERN } from "./codex-routing";
import { LINK_MANAGEMENT_PREFIX } from "./management-routes";
import { parseRouteClientOutcomes, ROUTE_INTENT_DIGEST_PATTERN, routeClientOutcomesForPeer, type RouteClientOutcome } from "./route-intent";

/** The one write a Child may send its Home over the link. */
export const LINK_CHILD_PARITY_PATH = `${LINK_MANAGEMENT_PREFIX}/child-parity`;
/** A report is four short fields; anything larger is refused while it is still being read. */
export const LINK_CHILD_PARITY_MAX_BYTES = 8192;

const LINK_ID = /^lnk_[0-9a-f]{16}$/;
/** 2001-09-09 .. 2286-11-20: any epoch-millisecond time a real clock reports. */
const MIN_EPOCH_MS = 1_000_000_000_000;
const MAX_EPOCH_MS = 9_999_999_999_999;

export interface LinkChildParityReport {
  linkId: string;
  /** Epoch ms of the Child's last successful apply of a different Home settings document. */
  lastApplyAt: number | null;
  /** Epoch ms of the Child runtime's process start. */
  runtimeStartedAt: number;
  /** `appliedCodexSettingsDigest` of the applied settings; null before any apply. */
  appliedCodexSettingsDigest: string | null;
  appliedRouteIntentDigest?: string | null;
  routeClientOutcomes?: RouteClientOutcome[];
  /**
   * codexRoutingDigest of the routing document the Child applied (src/link/codex-routing.ts). Sent only by a Child
   * that read the document from this Home; absent from every older report.
   */
  appliedCodexRoutingDigest?: string;
  /**
   * Increases with every report this runtime process sends. With `runtimeStartedAt` it orders
   * reports, so a late POST from an older runtime or an earlier send never replaces a newer one.
   */
  sequence: number;
}

/** The per-link fields `GET /api/link/status` carries; every one is null until a report arrives. */
export interface LinkChildParity {
  lastApplyAt: number | null;
  runtimeStartedAt: number | null;
  appliedCodexSettingsDigest: string | null;
  appliedRouteIntentDigest?: string | null;
  routeClientOutcomes?: RouteClientOutcome[];
  /** Epoch ms the Home received the report (the Home's clock; the other times are the Child's). */
  reportedAt: number | null;
}

export const EMPTY_LINK_CHILD_PARITY: LinkChildParity = Object.freeze({
  lastApplyAt: null, runtimeStartedAt: null, appliedCodexSettingsDigest: null, reportedAt: null,
});

export function isEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_EPOCH_MS && value <= MAX_EPOCH_MS;
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every(key => keys.includes(key));
}

// Kept on the native Request only after session consumption. A key-only request retains
// the original exact-key schema. No peer-supplied data header can set this marker.
const extensible = new WeakSet<Request>();
export function allowExtendedParity(req: Request): void { extensible.add(req); }

export function parseIncomingChildParity(req: Request, input: unknown): LinkChildParityReport | null {
  if (!extensible.has(req) || !input || typeof input !== "object" || Array.isArray(input)) return parseLinkChildParityReport(input);
  const fields = new Set([...BASE_FIELDS, ...ROUTE_FIELDS, ROUTING_FIELD]);
  return parseLinkChildParityReport(Object.fromEntries(Object.entries(input).filter(([field]) => fields.has(field))));
}

const BASE_FIELDS = ["linkId", "lastApplyAt", "runtimeStartedAt", "appliedCodexSettingsDigest", "sequence"];
const ROUTE_FIELDS = ["appliedRouteIntentDigest", "routeClientOutcomes"];
const ROUTING_FIELD = "appliedCodexRoutingDigest";

/** Strict v2 validation, also used after projecting a negotiated report onto its known fields. */
export function parseLinkChildParityReport(value: unknown): LinkChildParityReport | null {
  const base = BASE_FIELDS;
  const extended = [...base, ...ROUTE_FIELDS];
  const routing = ROUTING_FIELD;
  if (!exactKeys(value, base) && !exactKeys(value, extended)
    && !exactKeys(value, [...base, routing]) && !exactKeys(value, [...extended, routing])) return null;
  const { linkId, lastApplyAt, runtimeStartedAt, appliedCodexSettingsDigest: digest, sequence } = value;
  if (typeof linkId !== "string" || !LINK_ID.test(linkId)) return null;
  if (lastApplyAt !== null && !isEpochMs(lastApplyAt)) return null;
  if (!isEpochMs(runtimeStartedAt)) return null;
  if (digest !== null && (typeof digest !== "string" || !CODEX_SETTINGS_DIGEST_PATTERN.test(digest))) return null;
  // An apply has both a time and a digest; before the first apply it has neither.
  if ((lastApplyAt === null) !== (digest === null)) return null;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) return null;
  let route: Pick<LinkChildParityReport, "appliedRouteIntentDigest" | "routeClientOutcomes"> = {};
  if (Object.hasOwn(value, "appliedRouteIntentDigest")) {
    const routeDigest = value.appliedRouteIntentDigest;
    if (routeDigest !== null && (typeof routeDigest !== "string" || !ROUTE_INTENT_DIGEST_PATTERN.test(routeDigest))) return null;
    const outcomes = parseRouteClientOutcomes(value.routeClientOutcomes);
    if (!outcomes) return null;
    route = { appliedRouteIntentDigest: routeDigest, routeClientOutcomes: routeClientOutcomesForPeer(outcomes) };
  }
  let applied: Pick<LinkChildParityReport, "appliedCodexRoutingDigest"> = {};
  if (Object.hasOwn(value, routing)) {
    const routingDigest = value[routing];
    if (typeof routingDigest !== "string" || !CODEX_ROUTING_DIGEST_PATTERN.test(routingDigest)) return null;
    applied = { appliedCodexRoutingDigest: routingDigest };
  }
  return { linkId, lastApplyAt, runtimeStartedAt, appliedCodexSettingsDigest: digest, sequence, ...route, ...applied };
}

export interface LinkChildParityStore {
  /**
   * Keep the report for its link unless a newer one is already kept (by `runtimeStartedAt`, then
   * `sequence`), dropping every entry whose link is not in `currentLinkIds`. True when kept.
   */
  record(report: LinkChildParityReport, currentLinkIds: ReadonlySet<string>): boolean;
  get(linkId: string): LinkChildParity;
  /**
   * The routing digest the link's last kept report carried, or null. Kept apart from get(), whose rows every status
   * reader sees: an older ocx link status validates those rows key by key.
   */
  appliedRouting(linkId: string): string | null;
  clear(): void;
}

export function createLinkChildParityStore(now: () => number = Date.now): LinkChildParityStore {
  const reports = new Map<string, LinkChildParity & { sequence: number; routing: string | null }>();
  return {
    record(report, currentLinkIds) {
      for (const id of reports.keys()) if (!currentLinkIds.has(id)) reports.delete(id);
      if (!currentLinkIds.has(report.linkId)) return false;
      const kept = reports.get(report.linkId);
      if (kept && (kept.runtimeStartedAt! > report.runtimeStartedAt
        || (kept.runtimeStartedAt === report.runtimeStartedAt && kept.sequence >= report.sequence))) return false;
      reports.set(report.linkId, {
        lastApplyAt: report.lastApplyAt,
        runtimeStartedAt: report.runtimeStartedAt,
        appliedCodexSettingsDigest: report.appliedCodexSettingsDigest,
        ...(report.routeClientOutcomes === undefined ? {} : {
          appliedRouteIntentDigest: report.appliedRouteIntentDigest ?? null,
          routeClientOutcomes: routeClientOutcomesForPeer(report.routeClientOutcomes),
        }),
        reportedAt: now(),
        sequence: report.sequence,
        routing: report.appliedCodexRoutingDigest ?? null,
      });
      return true;
    },
    get(linkId) {
      const kept = reports.get(linkId);
      if (!kept) return { ...EMPTY_LINK_CHILD_PARITY };
      const { sequence: _sequence, routing: _routing, ...parity } = kept;
      return { ...parity, ...(parity.routeClientOutcomes === undefined ? {} : { routeClientOutcomes: routeClientOutcomesForPeer(parity.routeClientOutcomes) }) };
    },
    appliedRouting(linkId) { return reports.get(linkId)?.routing ?? null; },
    clear() { reports.clear(); },
  };
}

/** The Home's reports: one process-wide store, bounded by the link store on every write. */
export const homeLinkChildParity: LinkChildParityStore = createLinkChildParityStore();

/** Home link listener: is this the Child's report (exact path, POST, no query, no upgrade)? */
export function linkChildParityRouteAllowed(url: URL, req: Request): boolean {
  return url.pathname === LINK_CHILD_PARITY_PATH && req.method === "POST" && url.search === "" && !req.headers.has("upgrade");
}
