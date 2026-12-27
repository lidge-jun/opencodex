import { canonicalGuiBrowserOrigin, canonicalHttpOrigin, isWildcardStandalone, standaloneGuiPairingOrigin,
  standaloneGuiPairingOriginFor } from "../../lib/gui-pair-capability";
import { classifyRequestPeer } from "../../lib/request-peer-scope";
import { managementRequestOrigin } from "../auth-cors";
import { isPairingTransportPermitted, isRemoteGuiBrowserOriginAllowed, standalonePairingPeerAllowed } from "../gui-session";
import { hasHumanDashboardSession } from "./consent-session";
import type { OcxConfig } from "../../types";
import type { ManagementContext } from "./context";

/**
 * How the browser behind a read can get a session that may spend resets.
 *
 * - `here`: pair on the page it is already using.
 * - `open`: `origin` can be paired, but this page is not on it.
 * - `not-local`: the page is on a pairable origin, but the connection does not come from loopback
 *   (a published container port, a reverse proxy), so pairing would be refused.
 * - `unavailable`: no origin of this proxy can be paired.
 */
export type ResetSessionPairing =
  | { state: "here" | "open" | "not-local"; origin: string }
  | { state: "unavailable"; origin: null };

export type ResetSessionCapability =
  | { sessionCanSpend: true }
  | { sessionCanSpend: false; sessionPairing: ResetSessionPairing };

const UNAVAILABLE: ResetSessionPairing = { state: "unavailable", origin: null };

/**
 * What the reset dialogs show before a confirmation. It is advice: every consume route enforces
 * `hasHumanDashboardSession` again, and pairing has its own admission checks.
 */
export function resetSessionCapability(
  ctx: Pick<ManagementContext, "req" | "config" | "principal" | "guiSessionIssuance"> & Partial<Pick<ManagementContext, "deps">>,
): ResetSessionCapability {
  return hasHumanDashboardSession(ctx)
    ? { sessionCanSpend: true }
    : { sessionCanSpend: false, sessionPairing: resetSessionPairing(ctx.req, ctx.config, ctx.deps?.liveListenPort?.() ?? ctx.config.port) };
}

function resetSessionPairing(req: Request, config: OcxConfig, livePort: number): ResetSessionPairing {
  const server = managementRequestOrigin(req, config);
  // A relayed or cross-origin dashboard names its own page; otherwise the page is this server.
  const page = canonicalGuiBrowserOrigin(req.headers.get("x-opencodex-gui-origin") ?? req.headers.get("Origin")) ?? server;
  if (config.runtimeRole === "hub") {
    // A hub grant is redeemed only by a request to the public origin, over HTTPS or loopback.
    const publicOrigin = canonicalHttpOrigin(config.hub?.managementPublicOrigin);
    if (!publicOrigin || !isPairingTransportPermitted(publicOrigin)) return UNAVAILABLE;
    return server === publicOrigin && page && isRemoteGuiBrowserOriginAllowed(page, config)
      ? { state: "here", origin: page } : { state: "open", origin: publicOrigin };
  }
  // `ocx gui pair` refuses a proxy that is not on its configured port.
  if (livePort !== config.port) return UNAVAILABLE;
  // The CLI reaches a wildcard listener on 127.0.0.1. Declared as a proxy, that address looks relayed, so
  // no code can be issued, whichever loopback address the browser uses.
  if (isWildcardStandalone(config) && !classifyRequestPeer("public", "127.0.0.1", config.dashboardTrustedProxy).local) return UNAVAILABLE;
  const pairable = standaloneGuiPairingOriginFor(config, server);
  if (pairable) {
    // A code is redeemed only from a page this proxy serves, so another page has to open it first.
    return { state: !standalonePairingPeerAllowed(config) ? "not-local" : page === pairable ? "here" : "open", origin: pairable };
  }
  if (!isWildcardStandalone(config)) {
    const configured = standaloneGuiPairingOrigin(config);
    return configured ? { state: "open", origin: configured } : UNAVAILABLE;
  }
  const origin = standaloneGuiPairingOriginFor(config, new URL(`http://127.0.0.1:${config.port}`).origin);
  return origin ? { state: "open", origin } : UNAVAILABLE;
}
