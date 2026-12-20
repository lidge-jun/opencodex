import { createHash } from "node:crypto";

const KIMI_CODING_PROVIDERS = new Set(["kimi", "kimi-responses", "kimi-code"]);

/** Kimi Coding rosters are plan/account scoped; a cached list must not cross accounts or origins. */
export function isKimiCodingCatalogProvider(name: string, baseUrl: string): boolean {
  if (KIMI_CODING_PROVIDERS.has(name)) return true;
  try {
    const parsed = new URL(baseUrl.trim());
    const path = parsed.pathname.replace(/\/+$/, "").replace(/\/models$/, "");
    return parsed.protocol === "https:"
      && (parsed.hostname === "api.kimi.com" || parsed.hostname === "api.kimi.ai")
      && path === "/coding/v1";
  } catch {
    return false;
  }
}

export interface KimiCatalogAuthorityInput {
  readonly providerName: string;
  readonly adapter: string;
  readonly baseUrl: string;
  readonly accountId?: string;
  readonly credentialGeneration?: string;
  readonly apiKey?: string;
}

/** Stable, irreversible cache/selector authority for Kimi Coding model discovery. */
export function kimiCatalogAuthority(input: KimiCatalogAuthorityInput): string | undefined {
  if (!isKimiCodingCatalogProvider(input.providerName, input.baseUrl)) return undefined;
  return createHash("sha256").update(JSON.stringify([
    input.providerName,
    input.adapter,
    input.baseUrl.trim().replace(/\/+$/, ""),
    input.accountId ?? null,
    input.credentialGeneration ?? null,
    input.apiKey ?? null,
  ])).digest("hex");
}
