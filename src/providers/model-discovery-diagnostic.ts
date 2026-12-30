/** Safe operator guidance for malformed upstream model lists. */
export function invalidModelDiscoveryHint(diagnostic?: string, skipInvalidRows = false): string {
  const pending = "A newly added API-key provider can keep its model selection pending while discovery fails";
  const staticRoster = "a static models list with liveModels: false avoids discovery for gateways publishing invalid rows.";
  if (!diagnostic) return `. ${pending}; ${staticRoster}`;
  if (skipInvalidRows) {
    return ` (${diagnostic}). modelDiscovery.skipInvalidRows left no usable row, so the listing stays rejected. ${pending}; ${staticRoster}`;
  }
  return ` (${diagnostic}). ${pending}; set modelDiscovery.skipInvalidRows: true on this provider to skip invalid rows and keep the valid ones, or use a static models list with liveModels: false to avoid discovery for gateways publishing invalid rows.`;
}

const skippedRowWarnings = new Map<string, string>();

/** Whether a successful listing that skipped invalid rows should be logged. */
export function shouldWarnSkippedModelRows(provider: string, skipped: number, rawCount: number): boolean {
  if (skipped <= 0) {
    skippedRowWarnings.delete(provider);
    return false;
  }
  const signature = `${skipped}/${rawCount}`;
  if (skippedRowWarnings.get(provider) === signature) return false;
  skippedRowWarnings.set(provider, signature);
  return true;
}
