/** Version counter for the online price catalog. */
let catalogVersion = 0;

/** Bumped on every change to a catalog snapshot; memoized prices and usage caches key on it. */
export function priceCatalogVersion(): number {
  return catalogVersion;
}

export function bumpPriceCatalogVersion(): void {
  catalogVersion++;
}
