import type { OcxProviderConfig } from "../../types";

/**
 * The role a `developer` message carries on the Chat wire, decided in one place for both the
 * translated adapter and the native passthrough.
 */
export function explicitChatDeveloperWireRole(
  provider: OcxProviderConfig,
): "developer" | "system" | undefined {
  if (provider.foldDeveloperRoleToSystem === undefined) return undefined;
  return provider.foldDeveloperRoleToSystem ? "system" : "developer";
}

/** The translated route's role: the recorded one, or `system` when nothing is recorded. */
export function translatedChatDeveloperWireRole(provider: OcxProviderConfig): "developer" | "system" {
  return explicitChatDeveloperWireRole(provider) ?? "system";
}

/**
 * Apply a recorded role to a caller-supplied `messages` array, leaving every other field of every
 * message, and the order of all of them, exactly as they arrived.
 */
export function applyExplicitChatDeveloperRole(messages: unknown, provider: OcxProviderConfig): unknown {
  const role = explicitChatDeveloperWireRole(provider);
  if (role === undefined || role === "developer" || !Array.isArray(messages)) return messages;
  let rewritten = false;
  const applied = messages.map(message => {
    if (typeof message !== "object" || message === null || Array.isArray(message)) return message;
    if ((message as { role?: unknown }).role !== "developer") return message;
    rewritten = true;
    return { ...(message as Record<string, unknown>), role };
  });
  return rewritten ? applied : messages;
}
