import type { ServerWebSocket } from "bun";
import type { OcxConfig } from "../../types";
import { isAdmissionCurrent } from "../auth-cors";
import type { WsData } from "../ws-bridge";
import { closeLiveSideband } from "./live-sideband";

/**
 * Per-key admission for the live/Realtime sideband relay after its handshake.
 *
 * The relay admits once, at the upgrade, and then carries audio for as long as the call lasts.
 * A configured key disabled, expired or deleted since then, or whose secret was rotated away, ends
 * the relay the way the Responses socket refuses its next turn. Each client frame asks before it
 * is relayed, and while any key-admitted sideband is open a sweep asks for every one of them, so a
 * call whose traffic is all upstream-to-client stops too. Only configured-key admissions are
 * tracked, because isAdmissionCurrent always admits loopback and environment-token sockets.
 */

/** While any key-admitted sideband is open, each one's admission is re-checked this often. */
export const LIVE_SIDEBAND_ADMISSION_SWEEP_MS = 30_000;
/** Close code for a sideband whose key no longer admits it; the same code a revoked link socket gets. */
export const LIVE_SIDEBAND_REVOKED_CLOSE = { code: 4401, reason: "api key revoked" } as const;

export function createLiveSidebandAdmissionWatch(config: Pick<OcxConfig, "apiKeys">) {
  const sockets = new Set<ServerWebSocket<WsData>>();
  let sweepHandle: ReturnType<typeof setInterval> | undefined;

  /** Whether the socket may keep relaying; a socket that may not is closed here. */
  const admitted = (ws: ServerWebSocket<WsData>): boolean => {
    if (isAdmissionCurrent(ws.data.admission, config)) return true;
    closeLiveSideband(ws, LIVE_SIDEBAND_REVOKED_CLOSE.code, LIVE_SIDEBAND_REVOKED_CLOSE.reason);
    return false;
  };

  const sweep = (): void => {
    for (const ws of sockets) {
      if (ws.data.liveClosing) continue;
      admitted(ws);
    }
  };

  const track = (ws: ServerWebSocket<WsData>): void => {
    if (ws.data.admission?.kind !== "configured") return;
    sockets.add(ws);
    if (sweepHandle !== undefined) return;
    sweepHandle = setInterval(sweep, LIVE_SIDEBAND_ADMISSION_SWEEP_MS);
    sweepHandle.unref?.();
  };

  const untrack = (ws: ServerWebSocket<WsData>): void => {
    if (!sockets.delete(ws) || sockets.size > 0 || sweepHandle === undefined) return;
    clearInterval(sweepHandle);
    sweepHandle = undefined;
  };

  return { admitted, track, untrack };
}
