import { canonicalGuiBrowserOrigin, canonicalHttpOrigin, isWildcardStandalone, standaloneGuiPairingOrigin,
  standaloneGuiPairingOriginFor } from "../../lib/gui-pair-capability";
import { classifyRequestPeer } from "../../lib/request-peer-scope";
import { managementRequestOrigin } from "../auth-cors";
import { isRemoteGuiBrowserOriginAllowed, standalonePairingPeerAllowed } from "../gui-session";
import { hasHumanDashboardSession } from "./consent-session";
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
  ctx: Pick<ManagementContext, "req" | "config" | "principal" | "guiSessionIssuance">,
): ResetSessionCapability {
  return hasHumanDashboardSession(ctx)
    ? { sessionCanSpend: true }
    : { sessionCanSpend: false, sessionPairing: resetSessionPairing(ctx) };
}

function resetSessionPairing({ req, config }: Pick<ManagementContext, "req" | "config">): ResetSessionPairing {
  if (config.runtimeRole === "hub") {
    // A relayed or cross-origin dashboard names its own page; otherwise the page is this server.
    const page = canonicalGuiBrowserOrigin(req.headers.get("x-opencodex-gui-origin") ?? req.headers.get("Origin"))
      ?? managementRequestOrigin(req, config);
    if (page && isRemoteGuiBrowserOriginAllowed(page, config)) return { state: "here", origin: page };
    const publicOrigin = canonicalHttpOrigin(config.hub?.managementPublicOrigin);
    return publicOrigin ? { state: "open", origin: publicOrigin } : UNAVAILABLE;
  }
  const page = standaloneGuiPairingOriginFor(config, managementRequestOrigin(req, config));
  if (page) return { state: standalonePairingPeerAllowed(config) ? "here" : "not-local", origin: page };
  if (!isWildcardStandalone(config)) {
    const configured = standaloneGuiPairingOrigin(config);
    return configured ? { state: "open", origin: configured } : UNAVAILABLE;
  }
  // A proxy declared on 127.0.0.1 makes every loopback peer look relayed, so a tunnel would be refused too.
  if (!classifyRequestPeer("public", "127.0.0.1", config.dashboardTrustedProxy).local) return UNAVAILABLE;
  const origin = standaloneGuiPairingOriginFor(config, new URL(`http://127.0.0.1:${config.port}`).origin);
  return origin ? { state: "open", origin } : UNAVAILABLE;
}
