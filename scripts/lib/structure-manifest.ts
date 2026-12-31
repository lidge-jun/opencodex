export type Manifest = {
  version: number;
  sizeBudgetLines: number;
  generatedPaths: string[];
  absentPaths: { path: string; reason: string }[];
  tiers: { id: number; name: string; purpose: string }[];
  /**
   * Files under structure/ that hold the doc entries in place of an inline `docs`, each a JSON
   * array in the shape of `docs` holding one tier, listed in tier order, so the doc map can grow
   * without pushing manifest.json past the repository's file-size cap.
   */
  docFiles?: string[];
  docs: { path: string; tier: number; title: string; scope: string; documents: string[] }[];
  contracts?: {
    version: 1;
    entries: {
      id: string;
      owner: { document: string; anchor: string };
      dependents: string[];
    }[];
  };
  grace: {
    undocumentedSourceAreas: { path: string; reason: string }[];
    unboundInvariants: { id: string; reason: string }[];
    oversizeDocs: string[];
    staleRefs: string[];
  };
};
