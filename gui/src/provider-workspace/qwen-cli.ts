import { QWEN_CLOUD_TOKEN_PLAN_BASE_URL } from "../../../src/providers/base-url-choices";

/** Matches the proxy's own rule: only the Token Plan destination has a CLI-read quota. */
export function usesQwenCli(item: { baseUrl?: string; authMode?: string }): boolean {
  return item.baseUrl?.replace(/\/+$/, "") === QWEN_CLOUD_TOKEN_PLAN_BASE_URL && (item.authMode ?? "key") === "key";
}
