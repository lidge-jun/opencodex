import { z } from "zod";

export const KNOWN_CONTRACT_PHASES = ["13", "14", "15", "16", "blocked"] as const;
export type ContractPhase = (typeof KNOWN_CONTRACT_PHASES)[number];

const KNOWN_PHASE_SET: ReadonlySet<string> = new Set(KNOWN_CONTRACT_PHASES);
const ALLOWED_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const NON_BLOCKED_ENGINES: ReadonlySet<string> = new Set(["ts", "rust"]);

export const RUST_ROUTE_STATUSES = [
  "ported",
  "unported-501",
  "not-registered-404",
  "blocked",
] as const;
export type RustRouteStatus = (typeof RUST_ROUTE_STATUSES)[number];

export const routeBlockerSchema = z.strictObject({
  id: z.string().min(1),
  ownerPhase: z.enum(KNOWN_CONTRACT_PHASES),
  reason: z.string().min(1),
});

export const requiredRouteEntrySchema = z.strictObject({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
  path: z.string().min(1),
  module: z.string().min(1),
  mutates: z.boolean(),
  auth: z.string().min(1),
  phase: z.enum(KNOWN_CONTRACT_PHASES),
  contractEngine: z.enum(["ts", "rust", "blocked"]),
  rustStatus: z.enum(RUST_ROUTE_STATUSES),
  blocker: routeBlockerSchema.optional(),
});

export type RequiredRouteEntry = z.infer<typeof requiredRouteEntrySchema>;

export const blockedAttributionEntrySchema = z.strictObject({
  blockerId: z.string().min(1),
  registryRoutes: z.number().int().nonnegative(),
  nonRegistryPaths: z.number().int().nonnegative(),
  total: z.number().int().positive(),
  reason: z.string().min(1),
});

export const requiredCoverageManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  contractSource: z.literal("contracts/management-routes.json"),
  targetPhase: z.enum(["13", "14"]),
  knownPhases: z.array(z.enum(KNOWN_CONTRACT_PHASES)).min(1),
  contractSummary: z.strictObject({
    totalRoutes: z.number().int().nonnegative(),
    totalNonRegistryPaths: z.number().int().nonnegative(),
    totalEndpoints: z.number().int().nonnegative(),
    byPhase: z.strictObject({
      "13": z.number().int().nonnegative(),
      "14": z.number().int().nonnegative(),
      "15": z.number().int().nonnegative(),
      "16": z.number().int().nonnegative(),
      blocked: z.number().int().nonnegative(),
    }),
  }),
  phaseSummary: z.strictObject({
    totalRequired: z.number().int().nonnegative(),
    registryRoutes: z.number().int().nonnegative(),
    nonRegistryPaths: z.number().int().nonnegative(),
    rustPorted: z.number().int().nonnegative(),
    tsOnlyWithBlocker: z.number().int().nonnegative(),
  }),
  requiredRoutes: z.array(requiredRouteEntrySchema),
  requiredNonRegistryPaths: z.array(requiredRouteEntrySchema),
  blockedAttribution: z.array(blockedAttributionEntrySchema),
});

export type RequiredCoverageManifest = z.infer<typeof requiredCoverageManifestSchema>;

export interface ManagementContractEntry {
  method: string;
  path: string;
  module: string;
  mutates: boolean;
  auth: string;
  phase?: string;
  engine?: string;
  blockerId?: string;
}

export interface ManagementRoutesContractDoc {
  schemaVersion: number;
  routes: readonly ManagementContractEntry[];
  nonRegistryPaths: readonly ManagementContractEntry[];
}

function exactRouteKey(entry: Pick<ManagementContractEntry, "method" | "path">): string {
  return `${entry.method} ${entry.path}`;
}

function validateBucket(
  label: string,
  manifestEntries: readonly RequiredRouteEntry[],
  contractEntries: readonly ManagementContractEntry[],
  targetPhase: "13" | "14",
  errors: string[],
): void {
  const expected = new Map<string, ManagementContractEntry>();
  for (const entry of contractEntries) {
    if (entry.phase !== targetPhase) continue;
    const key = exactRouteKey(entry);
    if (!expected.has(key)) expected.set(key, entry);
  }

  const seen = new Set<string>();
  for (const entry of manifestEntries) {
    const key = exactRouteKey(entry);
    if (seen.has(key)) errors.push(`duplicate manifest ${label} entry: ${key}`);
    seen.add(key);

    if (entry.phase !== targetPhase) {
      errors.push(`${label} ${key}: phase ${entry.phase} does not match targetPhase ${targetPhase}`);
    }
    const contract = expected.get(key);
    if (!contract) {
      errors.push(`extra manifest ${label} entry not in contract for target ${targetPhase}: ${key}`);
      continue;
    }
    if (entry.module !== contract.module) {
      errors.push(`${label} ${key}: module mismatch (${entry.module} vs ${contract.module})`);
    }
    if (entry.mutates !== contract.mutates) {
      errors.push(`${label} ${key}: mutates mismatch (${entry.mutates} vs ${contract.mutates})`);
    }
    if (entry.auth !== contract.auth) {
      errors.push(`${label} ${key}: auth mismatch (${entry.auth} vs ${contract.auth})`);
    }
    if (entry.contractEngine !== contract.engine) {
      errors.push(`${label} ${key}: contractEngine mismatch (${entry.contractEngine} vs ${String(contract.engine)})`);
    }
    if (entry.rustStatus === "blocked") {
      errors.push(`${label} ${key}: target ${targetPhase} entry cannot have rustStatus "blocked"`);
    }
    if (entry.rustStatus === "ported" && entry.blocker !== undefined) {
      errors.push(`${label} ${key}: ported route must not declare a blocker`);
    }
    if (entry.rustStatus !== "ported") {
      if (entry.blocker === undefined) {
        errors.push(`${label} ${key}: non-ported route (${entry.rustStatus}) requires explicit blocker attribution`);
      } else if (entry.blocker.ownerPhase !== targetPhase) {
        errors.push(`${label} ${key}: blocker.ownerPhase (${entry.blocker.ownerPhase}) must match targetPhase ${targetPhase}`);
      }
    }
  }

  for (const key of expected.keys()) {
    if (!seen.has(key)) errors.push(`missing manifest ${label} entry for target ${targetPhase}: ${key}`);
  }
}

function countContractPhases(
  contract: ManagementRoutesContractDoc,
  errors: string[],
): {
  byPhase: Record<ContractPhase, number>;
  blockedRegistry: Map<string, number>;
  blockedNonRegistry: Map<string, number>;
} {
  const byPhase: Record<ContractPhase, number> = { "13": 0, "14": 0, "15": 0, "16": 0, blocked: 0 };
  const blockedRegistry = new Map<string, number>();
  const blockedNonRegistry = new Map<string, number>();
  const seenGlobal = new Map<string, "routes" | "nonRegistryPaths">();

  const visit = (bucket: "routes" | "nonRegistryPaths", entries: readonly ManagementContractEntry[]) => {
    for (const entry of entries) {
      if (!ALLOWED_METHODS.has(entry.method)) {
        errors.push(`invalid or non-uppercase method ${JSON.stringify(entry.method)} on contract ${bucket} entry: ${entry.path}`);
      }
      const key = exactRouteKey(entry);
      const priorBucket = seenGlobal.get(key);
      if (priorBucket === bucket) {
        errors.push(`duplicate contract ${bucket} entry: ${key}`);
      } else if (priorBucket !== undefined) {
        errors.push(`overlapping contract entry across routes and nonRegistryPaths: ${key}`);
      } else {
        seenGlobal.set(key, bucket);
      }

      if (typeof entry.phase !== "string" || entry.phase.trim().length === 0) {
        errors.push(`unowned contract ${bucket} entry (missing phase): ${key}`);
        continue;
      }
      if (!KNOWN_PHASE_SET.has(entry.phase)) {
        errors.push(`unknown phase ${JSON.stringify(entry.phase)} on contract ${bucket} entry: ${key}`);
        continue;
      }
      const phase = entry.phase as ContractPhase;
      byPhase[phase] += 1;

      if (phase === "blocked") {
        if (entry.engine !== "blocked") {
          errors.push(`blocked contract ${bucket} entry must have engine "blocked": ${key}`);
        }
        if (typeof entry.blockerId !== "string" || entry.blockerId.trim().length === 0) {
          errors.push(`blocked contract ${bucket} entry missing blockerId: ${key}`);
          continue;
        }
        const map = bucket === "routes" ? blockedRegistry : blockedNonRegistry;
        map.set(entry.blockerId, (map.get(entry.blockerId) ?? 0) + 1);
      } else {
        if (typeof entry.engine !== "string" || !NON_BLOCKED_ENGINES.has(entry.engine)) {
          errors.push(`contract ${bucket} entry ${key} (phase ${phase}) has invalid engine ${JSON.stringify(entry.engine)}`);
        }
        if (entry.blockerId !== undefined) {
          errors.push(`non-blocked contract ${bucket} entry ${key} must not declare blockerId`);
        }
      }
    }
  };

  visit("routes", contract.routes);
  visit("nonRegistryPaths", contract.nonRegistryPaths);
  return { byPhase, blockedRegistry, blockedNonRegistry };
}

export function validateRequiredCoverageManifest(
  rawManifest: unknown,
  contract: ManagementRoutesContractDoc,
): string[] {
  const parsed = requiredCoverageManifestSchema.safeParse(rawManifest);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `schema ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  const manifest = parsed.data;
  const errors: string[] = [];

  if (contract.schemaVersion !== 1) {
    errors.push(`unsupported contract schemaVersion: ${String(contract.schemaVersion)}`);
  }

  const manifestPhases = [...manifest.knownPhases].sort();
  const expectedPhases = [...KNOWN_CONTRACT_PHASES].sort();
  if (JSON.stringify(manifestPhases) !== JSON.stringify(expectedPhases)) {
    errors.push(`knownPhases mismatch: expected ${expectedPhases.join(",")}, got ${manifestPhases.join(",")}`);
  }

  const { byPhase, blockedRegistry, blockedNonRegistry } = countContractPhases(contract, errors);

  const totalEndpoints = contract.routes.length + contract.nonRegistryPaths.length;
  if (manifest.contractSummary.totalRoutes !== contract.routes.length) {
    errors.push(`contractSummary.totalRoutes mismatch (${manifest.contractSummary.totalRoutes} vs ${contract.routes.length})`);
  }
  if (manifest.contractSummary.totalNonRegistryPaths !== contract.nonRegistryPaths.length) {
    errors.push(`contractSummary.totalNonRegistryPaths mismatch (${manifest.contractSummary.totalNonRegistryPaths} vs ${contract.nonRegistryPaths.length})`);
  }
  if (manifest.contractSummary.totalEndpoints !== totalEndpoints) {
    errors.push(`contractSummary.totalEndpoints mismatch (${manifest.contractSummary.totalEndpoints} vs ${totalEndpoints})`);
  }
  for (const phase of KNOWN_CONTRACT_PHASES) {
    if (manifest.contractSummary.byPhase[phase] !== byPhase[phase]) {
      errors.push(`contractSummary.byPhase[${phase}] mismatch (${manifest.contractSummary.byPhase[phase]} vs ${byPhase[phase]})`);
    }
  }

  const allBlockedIds = new Set([...blockedRegistry.keys(), ...blockedNonRegistry.keys()]);
  const seenBlockedIds = new Set<string>();
  for (const attr of manifest.blockedAttribution) {
    if (seenBlockedIds.has(attr.blockerId)) {
      errors.push(`duplicate blockedAttribution entry: ${attr.blockerId}`);
    }
    seenBlockedIds.add(attr.blockerId);
    const expReg = blockedRegistry.get(attr.blockerId) ?? 0;
    const expNonReg = blockedNonRegistry.get(attr.blockerId) ?? 0;
    if (attr.registryRoutes !== expReg || attr.nonRegistryPaths !== expNonReg || attr.total !== expReg + expNonReg) {
      errors.push(`blockedAttribution count mismatch for ${attr.blockerId}`);
    }
  }
  for (const id of allBlockedIds) {
    if (!seenBlockedIds.has(id)) errors.push(`missing blockedAttribution entry for ${id}`);
  }

  validateBucket("requiredRoutes", manifest.requiredRoutes, contract.routes, manifest.targetPhase, errors);
  validateBucket("requiredNonRegistryPaths", manifest.requiredNonRegistryPaths, contract.nonRegistryPaths, manifest.targetPhase, errors);

  const allTargetEntries = [...manifest.requiredRoutes, ...manifest.requiredNonRegistryPaths];
  const portedCount = allTargetEntries.filter((e) => e.rustStatus === "ported").length;
  const tsOnlyCount = allTargetEntries.filter((e) => e.rustStatus !== "ported").length;

  if (manifest.phaseSummary.registryRoutes !== manifest.requiredRoutes.length) {
    errors.push(`phaseSummary.registryRoutes mismatch (${manifest.phaseSummary.registryRoutes} vs ${manifest.requiredRoutes.length})`);
  }
  if (manifest.phaseSummary.nonRegistryPaths !== manifest.requiredNonRegistryPaths.length) {
    errors.push(`phaseSummary.nonRegistryPaths mismatch (${manifest.phaseSummary.nonRegistryPaths} vs ${manifest.requiredNonRegistryPaths.length})`);
  }
  if (manifest.phaseSummary.totalRequired !== allTargetEntries.length) {
    errors.push(`phaseSummary.totalRequired mismatch (${manifest.phaseSummary.totalRequired} vs ${allTargetEntries.length})`);
  }
  if (manifest.phaseSummary.rustPorted !== portedCount) {
    errors.push(`phaseSummary.rustPorted mismatch (${manifest.phaseSummary.rustPorted} vs ${portedCount})`);
  }
  if (manifest.phaseSummary.tsOnlyWithBlocker !== tsOnlyCount) {
    errors.push(`phaseSummary.tsOnlyWithBlocker mismatch (${manifest.phaseSummary.tsOnlyWithBlocker} vs ${tsOnlyCount})`);
  }

  return errors;
}
