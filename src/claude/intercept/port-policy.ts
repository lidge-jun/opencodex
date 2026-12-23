import type { OcxConfig } from "../../types";

/**
 * Port and enablement policy for the Claude intercept pair.
 *
 * These are pure functions of config, with no listener, CA, or picker dependency. They live
 * apart from `./runtime` because the first-party Desktop path reads them too: importing them
 * from `./runtime` made `desktop-first-party` reach the picker runtime, which reaches
 * `desktop-first-party` back. Keeping the policy in a leaf keeps that pair acyclic.
 */

export const CLAUDE_INTERCEPT_PORT_OFFSET = 100;

/** True when this install is a linked Child (`ocx link`) that relays data-plane calls to a Home Hub. */
export function isLinkedChildConfig(config: Pick<OcxConfig, "runtimeRole" | "client">): boolean {
  return config.runtimeRole === "client" && config.client?.transport === "link";
}

export function claudeInterceptEnabled(config: Pick<OcxConfig, "claudeCode" | "runtimeRole" | "client">): boolean {
  if (config.runtimeRole === "client" && !isLinkedChildConfig(config)) return false;
  if (config.claudeCode?.enabled === false) return false;
  return config.claudeCode?.intercept?.enabled !== false;
}

export function claudeInterceptProxyPort(config: Pick<OcxConfig, "claudeCode">, publicPort: number): number {
  const configured = config.claudeCode?.intercept?.port;
  if (typeof configured === "number" && Number.isInteger(configured) && configured >= 1 && configured <= 65535) return configured;
  // A kernel-assigned public port can be within 100 of the TCP limit.
  // Keep the usual spacing without clamping either proxy onto the public listener.
  const preferred = publicPort + CLAUDE_INTERCEPT_PORT_OFFSET;
  return preferred <= 65535 ? preferred : publicPort - CLAUDE_INTERCEPT_PORT_OFFSET;
}

/** Desktop's egress proxy for picker mode: the port after the intercept proxy (before it at 65535). */
export function claudePickerProxyPort(config: Pick<OcxConfig, "claudeCode">, publicPort: number): number {
  const interceptPort = claudeInterceptProxyPort(config, publicPort);
  return interceptPort < 65535 ? interceptPort + 1 : interceptPort - 1;
}
