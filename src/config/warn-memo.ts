const warnedConfigFallbacks = new Set<string>();
const warnedInheritedFastWireConflicts = new Set<string>();
/** Digest of the last rejected document backed up for each config path. */
const lastInvalidConfigBackups = new Map<string, string>();
let lastWarningReconciledGeneration = 0;

export function reconcileConfigWarningMemos(generation: number): number {
  if (generation <= lastWarningReconciledGeneration) return 0;
  const removed = warnedConfigFallbacks.size + warnedInheritedFastWireConflicts.size + lastInvalidConfigBackups.size;
  warnedConfigFallbacks.clear();
  warnedInheritedFastWireConflicts.clear();
  lastInvalidConfigBackups.clear();
  lastWarningReconciledGeneration = generation;
  return removed;
}

export function hasWarnedConfigFallback(configPath: string): boolean {
  return warnedConfigFallbacks.has(configPath);
}

export function markWarnedConfigFallback(configPath: string): void {
  warnedConfigFallbacks.add(configPath);
}

export function hasWarnedInheritedFastWireConflict(configPath: string): boolean {
  return warnedInheritedFastWireConflicts.has(configPath);
}

export function markWarnedInheritedFastWireConflict(configPath: string): void {
  warnedInheritedFastWireConflicts.add(configPath);
}

export function isLastInvalidConfigBackup(configPath: string, digest: string): boolean {
  return lastInvalidConfigBackups.get(configPath) === digest;
}

export function rememberInvalidConfigBackup(configPath: string, digest: string): void {
  lastInvalidConfigBackups.set(configPath, digest);
}
