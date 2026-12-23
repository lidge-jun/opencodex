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

type InterceptConfig = Pick<OcxConfig, "claudeCode" | "runtimeRole" | "client"> & { port?: number };

/** A bound listener follows live routing switches regardless of the next bind port. */
export function claudeInterceptConfigured(config: InterceptConfig): boolean {
  if (config.runtimeRole === "client" && !isLinkedChildConfig(config)) return false;
  if (config.claudeCode?.enabled === false) return false;
  return config.claudeCode?.intercept?.enabled !== false;
}

/** Starting a new pair or applying settings also requires a usable target port. */
export function claudeInterceptEnabled(config: InterceptConfig, publicPort = config.port ?? 10100): boolean {
  return claudeInterceptConfigured(config) && claudeInterceptProxyPort(config, publicPort) !== null;
}

/** An out-of-range default has no endpoint. Never redirect clients to a guessed port. */
export function claudeInterceptProxyPort(config: Pick<OcxConfig, "claudeCode">, publicPort: number): number | null {
  const configured = config.claudeCode?.intercept?.port;
  if (validPort(configured)) return configured;
  const derived = publicPort + CLAUDE_INTERCEPT_PORT_OFFSET;
  return validPort(derived) ? derived : null;
}

function validPort(port: number | undefined): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Desktop's egress proxy for picker mode: the port after the intercept proxy (before it at 65535). */
export function claudePickerProxyPort(config: Pick<OcxConfig, "claudeCode">, publicPort: number): number | null {
  const interceptPort = claudeInterceptProxyPort(config, publicPort);
  if (interceptPort === null) return null;
  return interceptPort < 65535 ? interceptPort + 1 : interceptPort - 1;
}
