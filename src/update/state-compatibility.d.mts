export const UPDATE_CONTRACT_FILENAME: "update-contract.json";
export const UPDATE_CONTRACT_SCHEMA: 1;
export interface UpdateContract {
  schema: 1;
  version: string;
  /** The commit the package was built from. */
  buildSha: string;
  engines: string[];
  /** Oldest and newest format this build accepts, by store id. */
  reads: Record<string, [oldest: number, newest: number]>;
  /** Format this build writes, by store id. */
  writes: Record<string, number>;
  /** Reserved. No build sets or acts on it yet. */
  rollbackFloor: string | null;
}
export function parseUpdateContract(text: string, expectedVersion: string | undefined):
  { ok: true; contract: UpdateContract } | { ok: false; reason: string };
export function stateCompatibilityRefusal(args: {
  packageDir: string;
  packageVersion: string | undefined;
  stateHome: string;
}): string | undefined;
export interface HomeCompatibilityRefusal {
  code: "damaged" | "unknown" | "incompatible";
  reason: string;
  /** Names the stores outside the read ranges. Also set for a damaged manifest whose readable rows show some. */
  incompatible?: string;
}
export function homeCompatibilityRefusal(args: {
  reads: Readonly<Record<string, readonly [oldest: number, newest: number]>>;
  target: string;
  stateHome: string;
  /** What a home without a manifest holds. By default the formats from before the manifest. */
  withoutManifest?: Readonly<Record<string, { format: number; kind: string }>>;
}): HomeCompatibilityRefusal | undefined;
