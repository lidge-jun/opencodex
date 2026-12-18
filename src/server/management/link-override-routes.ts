/**
 * PUT /api/link/{id}/overrides: set or clear one ocx-child link's per-link overrides (src/link/codex-routing.ts,
 * structure/remote-link.md "Per-link Codex routing").
 *
 * The write changes links.json and nothing else. It never touches the Home's config, its Codex config.toml or its
 * Codex settings document, never runs the Codex injection, reloads no supervisor and pushes nothing to the Child: the
 * Child reads its routing over the link at its next ocx-child sync.
 */
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { codexRoutingDigest, parseLinkOverrides, projectLinkCodexRouting } from "../../link/codex-routing";
import { leaseExpired } from "../../link/ephemeral-lease";
import { readLinkRetirement } from "../../link/retirement";
import type { LinkRecord } from "../../link/store";
import { readManagementJsonBodyOr } from "./body";
import type { ManagementContext } from "./context";
import { exactBody, fail, readStoreFor, writeStoreFor, type LinkRouteState } from "./link-route-state";

const LINK_ID = /^lnk_[0-9a-f]{16}$/;

type Outcome = LinkRecord | "not_found" | "unsupported" | "expired" | "removal";

export async function handleLinkOverrides(ctx: ManagementContext, state: LinkRouteState, id: string): Promise<Response> {
  if (!LINK_ID.test(id)) return fail("invalid_link_id", "The link id is invalid.", 400);
  const body = exactBody(await readManagementJsonBodyOr(ctx.req, null), ["codexDesktopAuthless"]);
  if (!body || typeof body.codexDesktopAuthless !== "boolean") {
    return fail("invalid_body", "Send exactly {\"codexDesktopAuthless\": true|false}.", 400);
  }
  const overrides = parseLinkOverrides(body);
  const now = ctx.deps.now ?? Date.now;
  // Same reservation a revoke and a lease renewal take: no Child job or removal runs on this link meanwhile.
  const { childOpsEngineFor } = await import("./link-child-ops-routes");
  const release = childOpsEngineFor(state).reserve(id);
  if (!release) return fail("link_operation_in_progress", "A Child operation or a revoke holds this link; wait for it to finish, then try again.", 409);
  try {
    let outcome: Outcome;
    try {
      outcome = withConfigMutationLockSync((): Outcome => {
        const current = readStoreFor(ctx);
        const record = current.links.find(link => link.id === id);
        if (!record) return "not_found";
        if (leaseExpired(record, now())) return "expired";
        // A retirement receipt holds the record as it was when the revoke began; changing it would strand that revoke.
        if (readLinkRetirement(record.id)) return "removal";
        if (record.childKind !== "ephemeral") return "unsupported";
        const { overrides: _previous, ...rest } = record;
        const next: LinkRecord = overrides ? { ...rest, overrides } : rest;
        if (JSON.stringify(next) !== JSON.stringify(record)) {
          writeStoreFor(ctx, { ...current, links: current.links.map(link => link.id === id ? next : link) });
        }
        return next;
      });
    } catch { return fail("link_override_failed", "The link store could not be updated.", 503); }
    if (outcome === "not_found") return fail("link_not_found", "No link has this id.", 404);
    if (outcome === "expired") return fail("lease_expired", "The lease has expired; issue a newer generation.", 409);
    if (outcome === "removal") return fail("link_removal_in_progress", "A revoke of this link is unfinished; finish it (ocx link revoke) first.", 409);
    if (outcome === "unsupported") {
      return fail("override_unsupported", "Only an ocx-child link takes a per-link Codex override; a full Child keeps its own codexDesktopAuthless setting.", 409);
    }
    const document = projectLinkCodexRouting(outcome);
    return Response.json({
      linkId: outcome.id,
      overrides: { codexDesktopAuthless: outcome.overrides?.codexDesktopAuthless === true },
      codexRouting: { mode: document.mode, digest: codexRoutingDigest(document) },
    }, { headers: { "cache-control": "no-store" } });
  } finally { release(); }
}

