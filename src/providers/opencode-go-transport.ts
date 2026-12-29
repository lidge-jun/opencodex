import { createHash } from "node:crypto";
import type { OcxProviderConfig } from "../types";
import { registryEntryForProviderDestination } from "./registry";
import { isOpenCodeGoGeminiDestination } from "../types/opencode-go";

export const OPENCODE_GO_SESSION_HEADER = "x-opencode-session";

function hasHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers ?? {}).some(key => key.toLowerCase() === target);
}

/** Derive a provider- and wire-scoped opaque value without exposing Codex task or subagent ids. */
export function deriveOpenCodeGoSessionId(sessionLane: string, wireProtocol: string): string {
  const digest = createHash("sha256")
    .update("opencodex/opencode-go/session/v2\0")
    .update(wireProtocol)
    .update("\0")
    .update(sessionLane)
    .digest("hex")
    .slice(0, 32);
  return `ocx_${digest}`;
}

/** Add Go affinity only to the canonical fixed-key destination. */
export function resolveOpenCodeGoTransport<T extends OcxProviderConfig>(
  provider: T,
  sessionLane: string | undefined,
  destinationProvider:
    Pick<OcxProviderConfig, "baseUrl" | "adapter">
    & Partial<Pick<OcxProviderConfig, "authMode">>,
): T {
  if (registryEntryForProviderDestination(destinationProvider)?.id !== "opencode-go"
    && !(provider.adapter === "google" && isOpenCodeGoGeminiDestination(provider))) return provider;
  if (!sessionLane) return provider;
  if (hasHeaderCaseInsensitive(provider.headers, OPENCODE_GO_SESSION_HEADER)) return provider;

  return {
    ...provider,
    headers: {
      // Kept as configured; the outbound header builder resolves references once.
      ...(provider.headers ?? {}),
      [OPENCODE_GO_SESSION_HEADER]: deriveOpenCodeGoSessionId(sessionLane, provider.adapter),
    },
  };
}
