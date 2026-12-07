import { buildExecArgv, remotePinnedSyncArgv } from "../link/ssh-argv";
import { classifySyncResult } from "../cli/sync-fanout";
import { requireRemotePlatformFramed } from "../link/remote-platform";
import { knownHostsFile, runnerFor } from "../server/management/link-route-state";
import type { ManagementContext } from "../server/management/context";
import type { RouteClientId } from "../link/route-intent";
import type { LinkRecord } from "../link/store";
import { homeRouteIntentWatch } from "../link/route-intent-watch";
import { homeLinkChildParity } from "../link/child-parity";
import { projectHomeRouteIntent } from "../link/route-intent";
import { readHomeRouteIntentStateAsideTolerant } from "./home-route-intent";
import { EPHEMERAL_NO_ROUTE_INTENT, routeIntentUpgradeReason, routeToDeviceStatus, type RouteToSyncRow } from "./route-to-status";

/** Reuse pinned sync: never run on a machine that has disconnected or joined another Home. */
export async function syncRouteToChild(link: LinkRecord, ctx: ManagementContext, overwriteConflict = false, overwriteClient?: RouteClientId): Promise<Omit<RouteToSyncRow, "id">> {
  // An ephemeral ocx-child never reads route intent; its catalog sync would apply none of it.
  if (link.childKind === "ephemeral") return { state: "unsupported", reason: EPHEMERAL_NO_ROUTE_INTENT };
  const oldPeer = routeIntentUpgradeReason(ctx.deps.linkListener?.().peerObservation?.(link.id).observed?.version);
  if (oldPeer) return { state: "unsupported", reason: oldPeer };
  if (link.direction === "client-initiated") {
    const notified = homeRouteIntentWatch.notify(link.id);
    return { state: "pending", reason: overwriteConflict
      ? "Reconciliation requested without conflict overwrite; run ocx route to sync --overwrite-conflict on the Child to authorize local overwrites"
      : notified ? "Immediate reconciliation requested; awaiting the Child apply report"
        : "No active Child watcher; pending next sync tick. Run ocx route to sync on the Child for immediate apply" };
  }
  try {
    const runner = runnerFor(ctx);
    const knownHosts = knownHostsFile(ctx);
    const platform = link.remotePlatform ?? await requireRemotePlatformFramed(runner, link.alias, link.explicitRoute ?? null, knownHosts);
    const result = await runner.run(buildExecArgv({ alias: link.alias, knownHostsFile: knownHosts, route: link.explicitRoute ?? null, argv: remotePinnedSyncArgv(link.id, platform, overwriteConflict, overwriteClient) }), { timeoutMs: 60_000, maxOutputBytes: 64 * 1024 });
    const verdict = classifySyncResult(result);
    if (verdict.state !== "synced") return { state: "failed", reason: verdict.reason ?? "child-sync-failed" };
    // classifySyncResult validates that exactly one selected-version marker exists.
    const selected = /^ocx-fanout:selected:(.+)$/m.exec(result.stderr)?.[1]?.trim();
    const oldSelected = routeIntentUpgradeReason(selected);
    if (oldSelected) return { state: "unsupported", reason: oldSelected };
    const peer = homeLinkChildParity.get(link.id);
    const document = projectHomeRouteIntent(ctx.config, ctx.version, link.id, readHomeRouteIntentStateAsideTolerant(ctx.config).state);
    const status = routeToDeviceStatus(link.id, link.alias, document, peer.routeClientOutcomes ?? [], peer.appliedRouteIntentDigest ?? null);
    return status.appliedRouteIntentDigest === status.desiredDigest
      ? { state: "synced" }
      : { state: "pending", reason: "Child has not confirmed this route intent; check route status after its next report" };
  } catch {
    return { state: "failed", reason: "child-sync-unavailable" };
  }
}
