import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ManagementRoute } from "../../src/server/management/route-registry";

export const ROUTE_PHASES = ["13", "14", "15", "16", "blocked"] as const;
export type RoutePhase = (typeof ROUTE_PHASES)[number];

export const ROUTE_ENGINES = ["ts", "partial", "both", "blocked"] as const;
export type RouteEngine = (typeof ROUTE_ENGINES)[number];

export const MANAGEMENT_ROUTE_AUTH_RULES = [
  "management",
  "management-or-local-read",
  "management-or-local-read-dashboard-unconfigured",
  "management-or-human-gui-session-for-meta-muse",
  "management-or-opencode-catalog",
  "management-or-account-switch",
  "management-or-aside-sync",
  "management-or-system-restart",
  "admin-token-or-desktop-snapshot-no-origin",
  "management-or-gui-session-revalidated",
  "management-local-operator",
  "management-trusted-loopback",
  "admin-token-only",
  "gui-session-only",
  "human-gui-session",
  "human-gui-session-local-loopback",
  "paired-gui-session",
  "paired-gui-session-trusted-loopback",
  "data-key-reveal-session",
  "desktop-browser-session-grant",
  "desktop-authorized-session",
  "local-provider-reload-capability",
  "link-paired-session",
  "link-dashboard-session",
  "link-admin-loopback",
  "link-dashboard-or-admin",
  "unauthenticated-optional-local-attestation",
  "unauthenticated-public-or-link-key",
  "unauthenticated-gui-static",
  "gui-session-bootstrap",
  "gui-pairing-grant-exchange",
  "gui-pair-capability",
  "gui-pair-capability-loopback",
  "data-plane-api-auth",
  "hub-relay-credential-issue",
  "hub-relay-credential-revoke",
  "hub-relay-read-or-management",
  "remote-workspace-pairing-code-no-origin",
  "remote-workspace-device-token-no-origin",
  "link-relay-mutual-hmac",
  "link-key-matching-link-id",
  "link-key",
  "link-key-owning-link",
  "link-key-passive-read-allowlist",
  "client-machine-gui-session",
  "client-machine-gui-session-then-403",
  "client-machine-hub-relay",
] as const;
export type ManagementRouteAuth = (typeof MANAGEMENT_ROUTE_AUTH_RULES)[number];

export interface ManagementRouteLedgerEntry {
  readonly method: ManagementRoute["method"];
  readonly path: string;
  readonly module: string;
  readonly mutates: boolean;
  readonly mechanism?: ManagementRoute["mechanism"];
  readonly exempt?: ManagementRoute["exempt"];
  readonly deprecated?: ManagementRoute["deprecated"];
  readonly phase: RoutePhase;
  readonly auth: ManagementRouteAuth;
  readonly engine: RouteEngine;
  readonly blockerId?: string;
  readonly pending?: readonly string[];
}

export interface NonRegistryRouteEntry {
  readonly method: ManagementRoute["method"];
  readonly path: string;
  readonly module: string;
  readonly mutates: boolean;
  readonly phase: RoutePhase;
  readonly auth: ManagementRouteAuth;
  readonly engine: RouteEngine;
  readonly blockerId?: string;
}

export interface ManagementRouteLedger {
  readonly schemaVersion: 1;
  readonly routes: readonly ManagementRouteLedgerEntry[];
  readonly nonRegistryPaths: readonly NonRegistryRouteEntry[];
}

export interface ValidateLedgerOptions {
  readonly scannedPairs?: ReadonlySet<string> | readonly string[];
  readonly repoRoot?: string;
}

const PHASE_SET = new Set<string>(ROUTE_PHASES);
const ENGINE_SET = new Set<string>(ROUTE_ENGINES);
const AUTH_SET = new Set<string>(MANAGEMENT_ROUTE_AUTH_RULES);
const BLOCKER_ID_RE = /^[a-z][a-z0-9-]*$/;

export function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

export function serializeManagementRouteLedger(ledger: ManagementRouteLedger): string {
  const formatArray = (items: readonly unknown[]): string[] => {
    if (items.length === 0) return [];
    return items.map((item, idx) => `    ${JSON.stringify(item)}${idx + 1 < items.length ? "," : ""}`);
  };
  return [
    "{",
    `  "schemaVersion": ${ledger.schemaVersion},`,
    '  "routes": [',
    ...formatArray(ledger.routes),
    "  ],",
    '  "nonRegistryPaths": [',
    ...formatArray(ledger.nonRegistryPaths),
    "  ]",
    "}",
    "",
  ].join("\n");
}

function validateClassificationFields(
  label: string,
  entry: Partial<ManagementRouteLedgerEntry>,
  errors: string[],
): void {
  if (typeof entry.phase !== "string" || !PHASE_SET.has(entry.phase)) {
    errors.push(`${label}: invalid or missing phase (${String(entry.phase)})`);
  }
  if (typeof entry.auth !== "string" || !AUTH_SET.has(entry.auth)) {
    errors.push(`${label}: invalid or missing auth (${String(entry.auth)})`);
  }
  if (typeof entry.engine !== "string" || !ENGINE_SET.has(entry.engine)) {
    errors.push(`${label}: invalid or missing engine (${String(entry.engine)})`);
  }
  if (entry.engine === "blocked") {
    if (typeof entry.blockerId !== "string" || !BLOCKER_ID_RE.test(entry.blockerId)) {
      errors.push(`${label}: engine="blocked" requires kebab-case blockerId`);
    }
    if (entry.phase !== "blocked") {
      errors.push(`${label}: engine="blocked" requires phase="blocked"`);
    }
  } else {
    if (entry.blockerId !== undefined) {
      errors.push(`${label}: blockerId is only allowed when engine="blocked"`);
    }
    if (entry.phase === "blocked") {
      errors.push(`${label}: phase="blocked" requires engine="blocked"`);
    }
  }
  if (entry.engine === "partial") {
    const validPending = Array.isArray(entry.pending)
      && entry.pending.length > 0
      && entry.pending.every(item => typeof item === "string" && item.trim().length > 0);
    if (!validPending) {
      errors.push(`${label}: engine="partial" requires non-empty pending[]`);
    }
  } else if (entry.pending !== undefined) {
    errors.push(`${label}: pending is only allowed when engine="partial"`);
  }
}

function checkRegistryMetadataMatch(
  label: string,
  entry: ManagementRouteLedgerEntry,
  expected: ManagementRoute,
  errors: string[],
): void {
  if (entry.module !== expected.module) {
    errors.push(`${label}: module mismatch (${entry.module} !== ${expected.module})`);
  }
  if (entry.mutates !== expected.mutates) {
    errors.push(`${label}: mutates mismatch (${entry.mutates} !== ${expected.mutates})`);
  }
  if (entry.mechanism !== expected.mechanism) {
    errors.push(`${label}: mechanism mismatch (${String(entry.mechanism)} !== ${String(expected.mechanism)})`);
  }
  if (JSON.stringify(entry.exempt ?? null) !== JSON.stringify(expected.exempt ?? null)) {
    errors.push(`${label}: exempt metadata mismatch`);
  }
  if (JSON.stringify(entry.deprecated ?? null) !== JSON.stringify(expected.deprecated ?? null)) {
    errors.push(`${label}: deprecated metadata mismatch`);
  }
  if (entry.deprecated !== undefined) {
    const { since, replacement, reason } = entry.deprecated;
    if (typeof since !== "string" || !since.trim()) {
      errors.push(`${label}: deprecated.since must be non-empty`);
    }
    if (typeof reason !== "string" || !reason.trim()) {
      errors.push(`${label}: deprecated.reason must be non-empty`);
    }
    if (typeof replacement !== "string" || !/^(?:GET|POST|PUT|PATCH|DELETE|HEAD) \/api\//.test(replacement)) {
      errors.push(`${label}: deprecated.replacement must match "METHOD /api/..."`);
    }
  }
}

function validateRegistryRoutes(
  routes: readonly ManagementRouteLedgerEntry[],
  registryRoutes: readonly ManagementRoute[],
  errors: string[],
): Set<string> {
  if (routes.length !== registryRoutes.length) {
    errors.push(`route count mismatch: ledger has ${routes.length}, registry has ${registryRoutes.length}`);
  }
  const seen = new Set<string>();
  const expectedByKey = new Map<string, ManagementRoute>();
  for (const route of registryRoutes) {
    expectedByKey.set(routeKey(route.method, route.path), route);
  }
  for (let i = 0; i < routes.length; i += 1) {
    const entry = routes[i]!;
    const key = routeKey(entry.method, entry.path);
    const label = `routes[${i}] (${key})`;
    if (seen.has(key)) errors.push(`${label}: duplicate route entry`);
    seen.add(key);
    validateClassificationFields(label, entry, errors);
    const expected = expectedByKey.get(key);
    if (!expected) {
      errors.push(`${label}: route not present in MANAGEMENT_ROUTES`);
    } else {
      checkRegistryMetadataMatch(label, entry, expected, errors);
    }
    const ordered = registryRoutes[i];
    if (ordered && routeKey(ordered.method, ordered.path) !== key) {
      errors.push(`${label}: declaration order mismatch (expected ${routeKey(ordered.method, ordered.path)})`);
    }
  }
  for (const route of registryRoutes) {
    const key = routeKey(route.method, route.path);
    if (!seen.has(key)) errors.push(`missing ledger entry for registered route: ${key}`);
    if (route.deprecated) {
      const target = expectedByKey.get(route.deprecated.replacement);
      if (!target) {
        errors.push(`${key}: deprecated.replacement "${route.deprecated.replacement}" is not in MANAGEMENT_ROUTES`);
      } else if (target.deprecated) {
        errors.push(`${key}: deprecated.replacement "${route.deprecated.replacement}" is itself deprecated`);
      }
    }
  }
  return seen;
}

function validateNonRegistryPaths(
  paths: readonly NonRegistryRouteEntry[],
  registryKeys: ReadonlySet<string>,
  errors: string[],
  repoRoot?: string,
): void {
  const seen = new Set<string>();
  for (let i = 0; i < paths.length; i += 1) {
    const entry = paths[i]!;
    const key = routeKey(entry.method, entry.path);
    const label = `nonRegistryPaths[${i}] (${key})`;
    if (typeof entry.path !== "string" || !entry.path.startsWith("/")) {
      errors.push(`${label}: path must start with "/"`);
    }
    if (typeof entry.module !== "string" || entry.module.trim().length === 0) {
      errors.push(`${label}: module must be non-empty`);
    } else if (repoRoot && !existsSync(join(repoRoot, `src/${entry.module}.ts`))) {
      errors.push(`${label}: module file src/${entry.module}.ts does not exist`);
    }
    if (typeof entry.mutates !== "boolean") {
      errors.push(`${label}: mutates must be boolean`);
    }
    if (seen.has(key)) errors.push(`${label}: duplicate non-registry path`);
    if (registryKeys.has(key)) errors.push(`${label}: duplicates a registered management route`);
    seen.add(key);
    validateClassificationFields(label, entry, errors);
  }
}

export function validateManagementRouteLedger(
  raw: unknown,
  registryRoutes: readonly ManagementRoute[],
  options: ValidateLedgerOptions = {},
): string[] {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return ["ledger must be a JSON object"];
  }
  const ledger = raw as Partial<ManagementRouteLedger>;
  if (ledger.schemaVersion !== 1) {
    errors.push(`unsupported schemaVersion: ${String(ledger.schemaVersion)}`);
  }
  if (!Array.isArray(ledger.routes)) {
    errors.push("ledger.routes must be an array");
    return errors;
  }
  if (!Array.isArray(ledger.nonRegistryPaths)) {
    errors.push("ledger.nonRegistryPaths must be an array");
    return errors;
  }
  const registryKeys = validateRegistryRoutes(ledger.routes, registryRoutes, errors);
  validateNonRegistryPaths(ledger.nonRegistryPaths, registryKeys, errors, options.repoRoot);
  if (options.scannedPairs) {
    for (const pair of options.scannedPairs) {
      if (!registryKeys.has(pair)) {
        errors.push(`scanned route missing from ledger: ${pair}`);
      }
    }
  }
  return errors;
}
