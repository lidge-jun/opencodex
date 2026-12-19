/**
 * link.ephemeral/1: leases for SSH-free ephemeral links (structure/remote-link.md, "Ephemeral leases").
 *
 * An ephemeral link is a client-initiated record (the Home never opens SSH to it) named by the instance id of a
 * machine that may be destroyed and recreated at any time, such as a MicroVM. Its key is never stored on the Home: the
 * record holds only the key's SHA-256 fingerprint, which is all Relay Auth v2 and link-ingress admission need, and the
 * key is not one of config.apiKeys, so no other ingress, key listing, reveal or client injection can see it. Removing
 * the record therefore revokes the key. A newer generation replaces the instance's record in one store write, and an
 * expired lease is refused by admission at once and then removed by the supervisor's sweep.
 *
 * Free of import-time side effects; store.ts validates the record shape through parseLinkLease.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { leaseKeyFingerprint, type LeaseAdmissionKey } from "../lib/link-lease-keys";

export { leaseKeyFingerprint, matchLeaseKey, type LeaseAdmissionKey } from "../lib/link-lease-keys";
import type { LinkRecord, LinkStore } from "./store";

export const LEASE_TTL_MIN_SECONDS = 30;
export const LEASE_TTL_MAX_SECONDS = 30 * 24 * 60 * 60;
/** How often the supervisor looks for an expired lease while any lease exists; admission never waits for it. */
export const LEASE_SWEEP_INTERVAL_MS = 5_000;
/**
 * Most unexpired leases one Home holds at once. Each leased Child keeps relay sessions open through whatever bridge
 * reaches this Home, so the cap bounds that load; a newer generation of a leased instance replaces it and is never
 * refused by the cap.
 */
export const MAX_EPHEMERAL_LEASES = 32;

export interface LinkLease {
  /** The machine this link belongs to; also the record's alias. */
  instanceId: string;
  /** Strictly increasing per instance while its record exists: a newer generation replaces the record. */
  generation: number;
  /** ISO time from which the link is refused and swept. */
  expiresAt: string;
  /** SHA-256 (hex) of the link key; the key itself is shown once at issue and never stored on the Home. */
  keyFingerprint: string;
}

/** The part of a lease a status reader sees: never the key fingerprint. */
export type LinkLeaseStatus = Omit<LinkLease, "keyFingerprint">;

const INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const LEASE_KEYS = new Set(["instanceId", "generation", "expiresAt", "keyFingerprint"]);

export function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && INSTANCE_ID.test(value);
}

export function isLeaseGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function isLeaseTtlSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= LEASE_TTL_MIN_SECONDS && value <= LEASE_TTL_MAX_SECONDS;
}

/** A lease exactly as links.json holds it, or null. Unknown fields are refused, as everywhere in that file. */
export function parseLinkLease(value: unknown): LinkLease | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some(key => !LEASE_KEYS.has(key))) return null;
  if (!isInstanceId(raw.instanceId) || !isLeaseGeneration(raw.generation)) return null;
  if (typeof raw.expiresAt !== "string" || !Number.isFinite(Date.parse(raw.expiresAt))) return null;
  if (typeof raw.keyFingerprint !== "string" || !FINGERPRINT.test(raw.keyFingerprint)) return null;
  return { instanceId: raw.instanceId, generation: raw.generation, expiresAt: raw.expiresAt, keyFingerprint: raw.keyFingerprint };
}

export function leaseStatus(lease: LinkLease): LinkLeaseStatus {
  return { instanceId: lease.instanceId, generation: lease.generation, expiresAt: lease.expiresAt };
}

export function leaseExpiresAt(now: number, ttlSeconds: number): string {
  return new Date(now + ttlSeconds * 1_000).toISOString();
}

/** A fresh link key in the format every Child accepts (ocx_data_ + 40 hex), with its id and fingerprint. */
export function newLeaseKey(): { id: string; key: string; fingerprint: string } {
  const key = "ocx_data_" + randomBytes(20).toString("hex");
  return { id: randomUUID(), key, fingerprint: leaseKeyFingerprint(key) };
}

/** True from the instant the lease expires; a record without a lease never expires. */
export function leaseExpired(record: Pick<LinkRecord, "lease">, now: number): boolean {
  return record.lease !== undefined && Date.parse(record.lease.expiresAt) <= now;
}

export function hasLeaseRecords(store: LinkStore): boolean {
  return store.links.some(link => link.lease !== undefined);
}

export function hasExpiredLease(store: LinkStore, now: number): boolean {
  return store.links.some(link => leaseExpired(link, now));
}

/** The store admission reads: every expired lease is dropped, so its key and link id stop authenticating at once. */
export function admissibleLinkStore(store: LinkStore, now: number): LinkStore {
  return hasExpiredLease(store, now) ? { ...store, links: store.links.filter(link => !leaseExpired(link, now)) } : store;
}

/** The keys of the admissible leases, for link-ingress admission. Pass an admissible store. */
export function leaseAdmissionKeys(store: LinkStore): LeaseAdmissionKey[] {
  return store.links.flatMap(link => link.lease ? [{ keyId: link.apiKeyId, fingerprint: link.lease.keyFingerprint }] : []);
}

export function findLeaseRecord(store: LinkStore, instanceId: string): LinkRecord | undefined {
  return store.links.find(link => link.lease?.instanceId === instanceId);
}

export type EphemeralIssueRefusal = "generation_stale" | "generation_exists" | "link_exists" | "lease_limit";
export type EphemeralIssuePlan = { ok: true; prior: LinkRecord | null } | { ok: false; code: EphemeralIssueRefusal };

/**
 * What issuing generation for instanceId does to this store: create, replace its prior record, or refuse. A plain
 * client-initiated link already named instanceId is never replaced. A Home-initiated link of the same alias is another
 * trust path and does not block it, as it does not block ocx link issue.
 *
 * The lease cap counts the live leases after the write: every unexpired lease other than this instance's record, plus
 * the new one. It refuses only when that exceeds {@link MAX_EPHEMERAL_LEASES} and the instance's record was not itself
 * live, so replacing a live generation never raises the count and is never refused, even on a Home already over the cap.
 */
export function planEphemeralIssue(store: LinkStore, instanceId: string, generation: number, now: number): EphemeralIssuePlan {
  const prior = findLeaseRecord(store, instanceId);
  if (prior) {
    if (prior.lease!.generation === generation) return { ok: false, code: "generation_exists" };
    if (prior.lease!.generation > generation) return { ok: false, code: "generation_stale" };
  } else if (store.links.some(link => link.direction === "client-initiated" && link.alias === instanceId)) return { ok: false, code: "link_exists" };
  const priorLive = prior !== undefined && !leaseExpired(prior, now);
  const liveAfter = store.links.filter(link => link.lease !== undefined && link !== prior && !leaseExpired(link, now)).length + 1;
  if (!priorLive && liveAfter > MAX_EPHEMERAL_LEASES) return { ok: false, code: "lease_limit" };
  return { ok: true, prior: prior ?? null };
}

export interface LeaseSweepDeps {
  readStore: () => LinkStore;
  writeStore: (store: LinkStore) => void;
  /** An unfinished removal (its retirement receipt) owns this link; the sweep leaves it to that removal. */
  hasRetirement: (linkId: string) => boolean;
  now: number;
}

/**
 * Remove every expired lease record in one store write; the record is the key, so this also revokes it. Run it under
 * the config mutation lock (the caller's), which every writer of links.json takes. No SSH, no tombstone, no receipt:
 * an ephemeral link has no machine the Home could clean. Returns the removed link ids.
 */
export function sweepExpiredEphemeralLinks(deps: LeaseSweepDeps): string[] {
  const store = deps.readStore();
  const removed = store.links.filter(link => leaseExpired(link, deps.now) && !deps.hasRetirement(link.id)).map(link => link.id);
  if (removed.length > 0) deps.writeStore({ ...store, links: store.links.filter(link => !removed.includes(link.id)) });
  return removed;
}
