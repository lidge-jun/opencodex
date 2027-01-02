import type { OcxParsedRequest } from "../types";

export function persistentToolCatalog(parsed: OcxParsedRequest): OcxParsedRequest {
  return parsed._providerPersistent && parsed.options.toolChoice === "none"
    ? { ...parsed, options: { ...parsed.options, toolChoice: undefined } } : parsed;
}
