import { stripGrokConfig } from "../grok/inject";

export function runGrokRoutingRestore(params: { readonly grokHome?: string }): ReturnType<typeof stripGrokConfig> {
  return stripGrokConfig(params.grokHome ? { grokHome: params.grokHome } : {});
}
