import type { OcxProviderConfig } from "../../types";

/** The `parallel_tool_calls` value for a translated Chat request, or `undefined` to omit the key. */
export function chatParallelToolCallsWireValue(
  provider: OcxProviderConfig,
  requested: boolean | undefined,
): boolean | undefined {
  if (provider.parallelToolCalls === false) {
    // NIM documents the Boolean defaulting to false and kimi rejects true; pin the wire bit so Codex
    // cannot opt in via request.options.
    const pinned = provider.baseUrl === "https://integrate.api.nvidia.com/v1"
      || provider.pinParallelToolCallsFalse === true;
    return pinned ? false : undefined;
  }
  if (provider.parallelToolCalls === true) return requested !== false;
  return requested === false ? false : undefined;
}
