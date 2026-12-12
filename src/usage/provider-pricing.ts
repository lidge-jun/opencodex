export interface ProviderPriceReference {
  provider: string;
  modelId: string;
}

export interface ProviderPricing {
  /** A synchronous mapping to a compiled vendor price, stable for the life of this registration. */
  priceReference?(modelId: string): ProviderPriceReference | undefined;
  /** Leave unmatched models out of the online catalog lookup. */
  skipOnlineCatalog?: boolean;
  /** Use a measured `usage.providerCost` when no price matches. */
  acceptReportedCost?: boolean;
}

const registry = new Map<string, ProviderPricing>();
let version = 0;

/** Register by usage pricing namespace. The returned function removes this registration. */
export function registerProviderPricing(provider: string, pricing: ProviderPricing): () => void {
  const entry = { ...pricing };
  registry.set(provider, entry);
  version++;
  return () => {
    if (registry.get(provider) !== entry) return;
    registry.delete(provider);
    version++;
  };
}

export function providerPricing(provider: string): Readonly<ProviderPricing> | undefined {
  return registry.get(provider);
}

export function resolveProviderPriceReference(provider: string, modelId: string): ProviderPriceReference | undefined {
  const entry = registry.get(provider);
  try {
    return entry?.priceReference?.(modelId);
  } catch {
    if (registry.get(provider) === entry) {
      registry.delete(provider);
      version++;
      console.error("[opencodex] provider pricing registration disabled: pricing_callback_exception");
    }
    return undefined;
  }
}

export function providerPricingVersion(): number {
  return version;
}
