/**
 * link.ephemeral/1 management routes (structure/remote-link.md, "Ephemeral leases"): issue a leased, SSH-free link for
 * one generation of an instance, and renew the current generation's lease. Removal is the ordinary revoke
 * (DELETE /api/link/<id>), which for a client-initiated link runs no remote cleanup and writes no tombstone.
 *
 * Nothing here runs SSH. The key is generated here, shown once in the issue answer and stored nowhere: the record keeps
 * only its fingerprint, so replacing or removing the record revokes the key in the same store write.
 */
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { clearCompensationFailed, compensationPath } from "../../link/compensation";
import {
  findLeaseRecord, isInstanceId, isLeaseGeneration, isLeaseTtlSeconds, leaseExpired, leaseExpiresAt, leaseStatus, newLeaseKey,
  planEphemeralIssue, type EphemeralIssueRefusal,
} from "../../link/ephemeral-lease";
import { isLinkPort } from "../../link/ports";
import { readLinkRetirement } from "../../link/retirement";
import { assertSshAlias } from "../../link/ssh-argv";
import { newLinkId, type LinkRecord } from "../../link/store";
import { parseLinkOverrides } from "../../link/codex-routing";
import { reconcileHomeRouteDevices } from "../../routing/home-route-intent";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { compensateNewLink, exactBody, fail, port, readStoreFor, writeStoreFor, type LinkRouteState } from "./link-route-state";

const REFUSALS: Record<EphemeralIssueRefusal, string> = {
  generation_exists: "This generation of the instance is already linked, and its key is shown only once; issue a newer generation.",
  generation_stale: "A newer generation of this instance is already linked.",
  link_exists: "A link that is not an ephemeral lease already uses this instance id as its alias.",
  lease_limit: "This Home already holds the most live ephemeral leases it allows; revoke one or let it expire, then issue again.",
};

const removalInProgress = (): Response => fail("link_removal_in_progress", "A revoke of this instance's link is unfinished; finish it (ocx link revoke) and issue again.", 409);
const operationInProgress = (): Response => fail("link_operation_in_progress", "A Child operation or a revoke holds this instance's link; wait for it to finish, then try again.", 409);

function validInstanceId(value: unknown): value is string {
  if (!isInstanceId(value)) return false;
  try { assertSshAlias(value); return true; } catch { return false; }
}

/** Reserve a link against Child jobs and a concurrent removal, as a revoke does; null when something holds it. */
async function reserveLink(state: LinkRouteState, linkId: string): Promise<(() => void) | null> {
  const { childOpsEngineFor } = await import("./link-child-ops-routes");
  return childOpsEngineFor(state).reserve(linkId);
}

/**
 * POST /api/link/ephemeral {instanceId, generation, leaseTtlSeconds, tunnelPort, overrides?}. overrides is the new
 * generation's own per-link Codex routing ({codexDesktopAuthless}); a replacement never inherits the previous one.
 */
export async function issueEphemeralLink(ctx: ManagementContext, state: LinkRouteState): Promise<Response> {
  const raw = await readManagementJsonBodyOr(ctx.req, null);
  const required = ["instanceId", "generation", "leaseTtlSeconds", "tunnelPort"];
  const body = exactBody(raw, required) ?? exactBody(raw, [...required, "overrides"]);
  const overrides = body ? parseLinkOverrides(body.overrides) : null;
  if (!body || !validInstanceId(body.instanceId) || !isLeaseGeneration(body.generation) || !isLeaseTtlSeconds(body.leaseTtlSeconds) || !isLinkPort(body.tunnelPort)
    || overrides === null) {
    return fail("invalid_body", "instanceId, generation (an integer of at least 1), leaseTtlSeconds (30 to 2592000) and tunnelPort are required; overrides, when sent, is {codexDesktopAuthless: boolean}.", 400);
  }
  const instanceId = body.instanceId, generation = body.generation, ttl = body.leaseTtlSeconds, tunnelPort = body.tunnelPort;
  const now = ctx.deps.now ?? Date.now;
  // Refusals that need no lock come before anything is reserved or generated.
  let planned: ReturnType<typeof planEphemeralIssue>;
  try { planned = planEphemeralIssue(readStoreFor(ctx), instanceId, generation, now()); } catch { return fail("link_issue_failed", "The link store could not be read.", 503); }
  if (!planned.ok) return fail(planned.code, REFUSALS[planned.code], 409);
  const prior = planned.prior;
  const releasePrior = prior ? await reserveLink(state, prior.id) : null;
  if (prior && !releasePrior) return operationInProgress();
  try {
    const key = newLeaseKey();
    const issuedAt = now();
    const record: LinkRecord = {
      id: newLinkId(), alias: instanceId, direction: "client-initiated", hostKeyFingerprint: null, tunnelPort,
      apiKeyId: key.id, createdAt: new Date(issuedAt).toISOString(), childKind: "ephemeral",
      lease: { instanceId, generation, expiresAt: leaseExpiresAt(issuedAt, ttl), keyFingerprint: key.fingerprint },
      ...(overrides ? { overrides } : {}),
    };
    // One locked write replaces the previous generation: from its rename on, the old record, and with it the old key,
    // is gone from every admission read, and the new one is admissible.
    let outcome: "written" | "changed" | "removal" | EphemeralIssueRefusal;
    try {
      outcome = withConfigMutationLockSync(() => {
        const current = readStoreFor(ctx);
        const plan = planEphemeralIssue(current, instanceId, generation, now());
        if (!plan.ok) return plan.code;
        if (JSON.stringify(plan.prior) !== JSON.stringify(prior)) return "changed";
        if (prior && readLinkRetirement(prior.id)) return "removal";
        if (current.links.some(link => link.id === record.id)) throw new Error("link id collision");
        writeStoreFor(ctx, { ...current, links: [...current.links.filter(link => link.id !== prior?.id), record] });
        return "written";
      });
    } catch {
      // The write can throw after its rename, with the previous generation already gone.
      state.listener.pruneChildAcpQuotas?.();
      return fail("link_issue_failed", "The link could not be issued.", 503);
    }
    if (outcome === "changed") return fail("link_changed", "The instance's link changed while this was issued; nothing was written. Try again.", 409);
    if (outcome === "removal") return removalInProgress();
    if (outcome !== "written") return fail(outcome, REFUSALS[outcome], 409);
    if (prior) {
      // Same as a revoke's commit: an open link WebSocket must not outlive its link.
      state.listener.closeLinkSockets?.(prior.id);
      try { clearCompensationFailed(prior.id, compensationPath()); } catch { /* a stale marker names a link that is gone */ }
      state.compensationFailures?.delete(prior.id);
      try { withConfigMutationLockSync(() => reconcileHomeRouteDevices(readStoreFor(ctx).links.map(link => link.id))); }
      catch { /* per-device route intent of a removed link is dropped by the next reconciliation */ }
    }
    let failureCode = "link_issue_failed";
    try {
      await state.listener.ensureStarted();
      if (state.listener.status().state !== "listening") {
        failureCode = "listener_unavailable";
        throw new Error("link listener unavailable");
      }
      await state.supervisor.ensureStarted();
      await state.supervisor.reload();
      const bound = readStoreFor(ctx);
      if (!port(bound.listenerPort)) throw new Error("link listener did not bind");
      // The waits above can be long (a listener close drains its streams). Hand out the key only while this exact link
      // still holds it and its lease has not run out, and report the lease as it stands now (a renewal may have moved it).
      const live = bound.links.find(link => link.id === record.id);
      if (!live?.lease || live.apiKeyId !== record.apiKeyId || live.lease.keyFingerprint !== key.fingerprint) {
        return fail("link_superseded", "A newer generation or a revoke replaced this link before it was ready; its key was never valid for use.", 409);
      }
      if (leaseExpired(live, now())) return fail("lease_expired", "The lease ran out before the link was ready; issue a newer generation.", 409);
      return Response.json({
        linkId: record.id, apiKeyId: record.apiKeyId, key: key.key, listenerPort: bound.listenerPort,
        lease: leaseStatus(live.lease), replacedLinkId: prior?.id ?? null,
      }, { headers: { "cache-control": "no-store" } });
    } catch {
      const compensation = await compensateNewLink(ctx, state, record);
      return compensation ?? fail(failureCode, failureCode === "listener_unavailable" ? "The link listener is unavailable." : "The link could not be issued.", 503);
    }
  } finally { releasePrior?.(); }
}

/** POST /api/link/ephemeral/renew {instanceId, generation, leaseTtlSeconds} */
export async function renewEphemeralLease(ctx: ManagementContext, state: LinkRouteState): Promise<Response> {
  const body = exactBody(await readManagementJsonBodyOr(ctx.req, null), ["instanceId", "generation", "leaseTtlSeconds"]);
  if (!body || !validInstanceId(body.instanceId) || !isLeaseGeneration(body.generation) || !isLeaseTtlSeconds(body.leaseTtlSeconds)) {
    return fail("invalid_body", "instanceId, generation (an integer of at least 1) and leaseTtlSeconds (30 to 2592000) are required.", 400);
  }
  const instanceId = body.instanceId, generation = body.generation, ttl = body.leaseTtlSeconds;
  const now = ctx.deps.now ?? Date.now;
  let existing: LinkRecord | undefined;
  try { existing = findLeaseRecord(readStoreFor(ctx), instanceId); } catch { return fail("lease_renew_failed", "The link store could not be read.", 503); }
  if (!existing) return fail("lease_not_found", "No ephemeral link leases this instance.", 404);
  const release = await reserveLink(state, existing.id);
  if (!release) return operationInProgress();
  try {
    let outcome: LinkRecord | "not_found" | "mismatch" | "expired" | "removal";
    try {
      outcome = withConfigMutationLockSync(() => {
        const current = readStoreFor(ctx);
        const record = findLeaseRecord(current, instanceId);
        // Bound to the link reserved above: a replacement since then is another link, whatever its generation.
        if (!record || record.id !== existing!.id) return "not_found";
        if (record.lease!.generation !== generation) return "mismatch";
        // An expired lease is final: it was refused from its expiry on, and the sweep removes it.
        if (leaseExpired(record, now())) return "expired";
        if (readLinkRetirement(record.id)) return "removal";
        const renewed: LinkRecord = { ...record, lease: { ...record.lease!, expiresAt: leaseExpiresAt(now(), ttl) } };
        writeStoreFor(ctx, { ...current, links: current.links.map(link => link.id === record.id ? renewed : link) });
        return renewed;
      });
    } catch { return fail("lease_renew_failed", "The lease could not be renewed.", 503); }
    if (outcome === "not_found") return fail("lease_not_found", "No ephemeral link leases this instance.", 404);
    if (outcome === "mismatch") return fail("lease_generation_mismatch", "Another generation of this instance holds the lease.", 409);
    if (outcome === "expired") return fail("lease_expired", "The lease has expired; issue a newer generation.", 409);
    if (outcome === "removal") return removalInProgress();
    // The supervisor re-reads the store so its lease timer sees the new expiry. Never while it is stopped: its reload would
    // start it, and with it every Home-initiated tunnel, on a Home whose listener could not bind (the fallback sweep runs).
    if (state.supervisor.running?.() !== false) {
      try { await state.supervisor.reload(); } catch { /* the next sweep tick re-reads the store itself */ }
    }
    // Answer the lease as it stands after that wait, never one a revoke, a replacement or the sweep has ended.
    let live: LinkRecord | undefined;
    try { live = readStoreFor(ctx).links.find(link => link.id === outcome.id); } catch { live = undefined; }
    if (!live?.lease || live.lease.generation !== generation || leaseExpired(live, now())) {
      return fail("link_superseded", "The link was replaced, revoked or expired while the renewal finished.", 409);
    }
    return Response.json({ linkId: live.id, lease: leaseStatus(live.lease) }, { headers: { "cache-control": "no-store" } });
  } finally { release(); }
}
