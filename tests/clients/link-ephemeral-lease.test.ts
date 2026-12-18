/**
 * link.ephemeral/1: the lease rules of an SSH-free ephemeral link (structure/remote-link.md, "Ephemeral leases").
 * The store accepts a lease only on a client-initiated record named by its instance id; admission drops an expired
 * lease at once; the sweep revokes the key and removes the record of an expired lease, never writing a tombstone.
 */
import { describe, expect, test } from "bun:test";
import {
  admissibleLinkStore, LEASE_SWEEP_INTERVAL_MS, LEASE_TTL_MAX_SECONDS, LEASE_TTL_MIN_SECONDS, leaseAdmissionKeys, leaseExpired,
  leaseKeyFingerprint, matchLeaseKey, MAX_EPHEMERAL_LEASES, newLeaseKey, planEphemeralIssue, sweepExpiredEphemeralLinks,
} from "../../src/link/ephemeral-lease";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import { parseLinkStore, type LinkRecord, type LinkStore } from "../../src/link/store";
import { createLinkSupervisor } from "../../src/link/supervisor";
import type { SshRunner } from "../../src/link/ssh-runner";

const NOW = Date.parse("2026-12-17T00:00:00.000Z");

function leased(id: string, instanceId: string, generation: number, expiresAt = new Date(NOW + 60_000).toISOString()): LinkRecord {
  return {
    id, alias: instanceId, direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 19002,
    apiKeyId: id + "-key", createdAt: "2026-12-16T00:00:00.000Z", childKind: "ephemeral", lease: { instanceId, generation, expiresAt, keyFingerprint: leaseKeyFingerprint(id + "-secret") },
  };
}

function plain(id: string, alias: string, direction: "client-initiated" | "hub-initiated" = "client-initiated"): LinkRecord {
  return {
    id, alias, direction, hostKeyFingerprint: direction === "hub-initiated" ? "SHA256:abcdefghijklmnop" : null,
    tunnelPort: 19003, apiKeyId: id + "-key", createdAt: "2026-12-16T00:00:00.000Z",
  };
}

const store = (...links: LinkRecord[]): LinkStore => ({ version: 1, listenerPort: 19001, links });
const parse = (links: unknown[]) => parseLinkStore(JSON.stringify({ version: 1, listenerPort: null, links }));

describe("links.json lease records", () => {
  test("a client-initiated record named by its instance id keeps its lease", () => {
    const record = leased("lnk_0000000000000001", "vm-a.1", 3);
    expect(parse([record]).links).toEqual([record]);
  });

  test("a lease is refused anywhere it could carry SSH state or a second identity", () => {
    const base = leased("lnk_0000000000000001", "vm-a", 1);
    const refused: unknown[] = [
      { ...base, direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnop" },
      { ...base, alias: "vm-b" },
      { ...base, lease: { ...base.lease, generation: 0 } },
      { ...base, lease: { ...base.lease, generation: 1.5 } },
      { ...base, lease: { ...base.lease, generation: "1" } },
      { ...base, lease: { ...base.lease, generation: Number.MAX_SAFE_INTEGER + 1 } },
      { ...base, lease: { ...base.lease, expiresAt: "soon" } },
      { ...base, lease: { ...base.lease, instanceId: "-vm" , } , alias: "-vm" },
      { ...base, lease: { ...base.lease, extra: true } },
      { ...base, lease: { ...base.lease, keyFingerprint: "ABC" } },
      { ...base, lease: { instanceId: "vm-a", generation: 1, expiresAt: base.lease!.expiresAt } },
      { ...base, lease: null },
      { ...base, childKind: "full" },
      { ...base, childKind: undefined },
      { ...base, remotePlatform: "posix" },
    ];
    for (const record of refused) expect(() => parse([record])).toThrow();
  });

  test("two records may not lease the same instance id", () => {
    expect(() => parse([leased("lnk_0000000000000001", "vm-a", 1), { ...leased("lnk_0000000000000002", "vm-a", 2) }])).toThrow();
  });

  test("records without a lease parse exactly as before", () => {
    const records = [plain("lnk_0000000000000001", "home-a", "hub-initiated"), plain("lnk_0000000000000002", "child-b")];
    expect(parse(records).links).toEqual(records);
  });
});

describe("lease admission and planning", () => {
  test("an expired lease is dropped from admission at its expiry instant; other records stay", () => {
    const live = leased("lnk_0000000000000001", "vm-a", 1, new Date(NOW + 1).toISOString());
    const due = leased("lnk_0000000000000002", "vm-b", 1, new Date(NOW).toISOString());
    const other = plain("lnk_0000000000000003", "child-c");
    expect(leaseExpired(live, NOW)).toBe(false);
    expect(leaseExpired(due, NOW)).toBe(true);
    expect(leaseExpired(other, NOW)).toBe(false);
    expect(admissibleLinkStore(store(live, due, other), NOW).links.map(link => link.id)).toEqual([live.id, other.id]);
  });

  test("a new generation replaces the instance's record; the same or an older one is refused", () => {
    const current = leased("lnk_0000000000000001", "vm-a", 4);
    expect(planEphemeralIssue(store(), "vm-a", 1, NOW)).toEqual({ ok: true, prior: null });
    expect(planEphemeralIssue(store(current), "vm-a", 5, NOW)).toEqual({ ok: true, prior: current });
    expect(planEphemeralIssue(store(current), "vm-a", 4, NOW)).toEqual({ ok: false, code: "generation_exists" });
    expect(planEphemeralIssue(store(current), "vm-a", 3, NOW)).toEqual({ ok: false, code: "generation_stale" });
    expect(planEphemeralIssue(store(plain("lnk_0000000000000002", "vm-a")), "vm-a", 1, NOW)).toEqual({ ok: false, code: "link_exists" });
    // A Home-initiated link under the same alias is a different trust path and does not block the lease.
    expect(planEphemeralIssue(store(plain("lnk_0000000000000002", "vm-a", "hub-initiated")), "vm-a", 1, NOW)).toEqual({ ok: true, prior: null });
  });

  test("the lease cap counts live leases after the write; a live replacement is never refused", () => {
    const ids = (n: number) => "lnk_" + n.toString(16).padStart(16, "0");
    const full = Array.from({ length: MAX_EPHEMERAL_LEASES }, (_, index) => leased(ids(index + 1), "vm-" + index, 1));
    // A new instance beyond the cap is refused; at the cap minus one it is admitted.
    expect(planEphemeralIssue(store(...full), "vm-new", 1, NOW)).toEqual({ ok: false, code: "lease_limit" });
    expect(planEphemeralIssue(store(...full.slice(1)), "vm-new", 1, NOW)).toEqual({ ok: true, prior: null });
    // A newer generation of a live leased instance replaces it at the cap, and even above it.
    expect(planEphemeralIssue(store(...full), "vm-0", 2, NOW)).toEqual({ ok: true, prior: full[0] });
    const over = [...full, leased(ids(99), "vm-over", 1)];
    expect(planEphemeralIssue(store(...over), "vm-over", 2, NOW)).toEqual({ ok: true, prior: over[MAX_EPHEMERAL_LEASES] });
    // An expired lease does not count, but replacing an expired instance adds a live one and is counted.
    const expiredPrior = leased(ids(100), "vm-expired", 1, new Date(NOW).toISOString());
    expect(planEphemeralIssue(store(...full, expiredPrior), "vm-expired", 2, NOW)).toEqual({ ok: false, code: "lease_limit" });
    expect(planEphemeralIssue(store(...full.slice(1), expiredPrior), "vm-expired", 2, NOW)).toEqual({ ok: true, prior: expiredPrior });
    // Non-lease links never count.
    expect(planEphemeralIssue(store(...full.slice(1), plain(ids(101), "child-x")), "vm-new", 1, NOW)).toEqual({ ok: true, prior: null });
  });

  test("the TTL bounds are part of the contract", () => {
    expect(LEASE_TTL_MIN_SECONDS).toBe(30);
    expect(LEASE_TTL_MAX_SECONDS).toBe(30 * 24 * 60 * 60);
  });
});

describe("lease keys", () => {
  test("a lease key is a Child-valid data key whose fingerprint is the Relay Auth v2 fingerprint", () => {
    const issued = newLeaseKey();
    expect(issued.key).toMatch(/^ocx_data_[0-9a-f]{40}$/);
    expect(issued.fingerprint).toBe(serviceApiTokenFingerprint(issued.key));
    expect(leaseKeyFingerprint(issued.key)).toBe(issued.fingerprint);
  });

  test("admission matches a presented key only against the leases still admissible", () => {
    const live = { ...leased("lnk_0000000000000001", "vm-a", 1), apiKeyId: "lease-a" };
    live.lease = { ...live.lease!, keyFingerprint: leaseKeyFingerprint("ocx_data_live") };
    const due = { ...leased("lnk_0000000000000002", "vm-b", 1, new Date(NOW).toISOString()), apiKeyId: "lease-b" };
    due.lease = { ...due.lease!, keyFingerprint: leaseKeyFingerprint("ocx_data_due") };
    const keys = leaseAdmissionKeys(admissibleLinkStore(store(live, due, plain("lnk_0000000000000003", "child-c")), NOW));
    expect(keys).toEqual([{ keyId: "lease-a", fingerprint: live.lease.keyFingerprint }]);
    expect(matchLeaseKey("ocx_data_live", keys)).toBe("lease-a");
    expect(matchLeaseKey("ocx_data_due", keys)).toBeNull();
    expect(matchLeaseKey("ocx_data_other", keys)).toBeNull();
    expect(matchLeaseKey("ocx_data_live", [])).toBeNull();
  });
});

describe("expired lease sweep", () => {
  function harness(initial: LinkStore, receipts: string[] = []) {
    let current = initial;
    let writes = 0;
    const removed = sweepExpiredEphemeralLinks({
      readStore: () => current,
      writeStore: next => { current = next; writes += 1; },
      hasRetirement: id => receipts.includes(id),
      now: NOW,
    });
    return { removed, writes, get store() { return current; } };
  }

  test("removes the record (and with it the key) of every expired lease, and nothing else", () => {
    const expired = leased("lnk_0000000000000001", "vm-a", 1, new Date(NOW - 1).toISOString());
    const live = leased("lnk_0000000000000002", "vm-b", 1);
    const other = plain("lnk_0000000000000003", "child-c");
    const h = harness(store(expired, live, other));
    expect(h.removed).toEqual([expired.id]);
    expect(h.writes).toBe(1);
    expect(h.store.links.map(link => link.id)).toEqual([live.id, other.id]);
  });

  test("a record an unfinished removal holds is left to that removal", () => {
    const held = leased("lnk_0000000000000001", "vm-a", 1, new Date(NOW - 1).toISOString());
    const h = harness(store(held), [held.id]);
    expect(h.removed).toEqual([]);
    expect(h.store.links).toEqual([held]);
  });

  test("nothing expired writes nothing", () => {
    const h = harness(store(leased("lnk_0000000000000001", "vm-a", 1)));
    expect(h.removed).toEqual([]);
    expect(h.writes).toBe(0);
  });
});

describe("supervisor lease timer", () => {
  const noSsh: SshRunner = {
    run: async () => { throw new Error("an ephemeral link must never run ssh"); },
    spawnTunnel: () => { throw new Error("an ephemeral link must never open an ssh tunnel"); },
  };

  function supervisorWith(links: LinkRecord[], clock: { now: number }) {
    const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
    let sweeps = 0;
    let release: (() => void) | undefined;
    const supervisor = createLinkSupervisor({
      readStore: () => store(...links),
      runner: noSsh,
      now: () => clock.now,
      setTimer: (callback, ms) => { const timer = { callback, ms, cleared: false }; timers.push(timer); return timer as unknown as ReturnType<typeof setInterval>; },
      clearTimer: timer => { (timer as unknown as { cleared: boolean }).cleared = true; },
      sweepExpiredLeases: () => { sweeps += 1; return new Promise<void>(resolve => { release = resolve; }); },
      readPidfile: () => null,
      writePidfile: () => {},
      removePidfile: () => {},
    });
    return { supervisor, timers, sweeps: () => sweeps, release: () => release?.() };
  }

  test("runs only while a lease exists and sweeps once per expiry, never touching ssh", async () => {
    const clock = { now: NOW };
    const h = supervisorWith([leased("lnk_0000000000000001", "vm-a", 1, new Date(NOW + 1_000).toISOString())], clock);
    h.supervisor.start();
    await h.supervisor.ensureStarted();
    const lease = h.timers.filter(timer => timer.ms === LEASE_SWEEP_INTERVAL_MS);
    expect(lease).toHaveLength(1);
    lease[0]!.callback();
    expect(h.sweeps()).toBe(0);
    clock.now = NOW + 1_000;
    lease[0]!.callback();
    lease[0]!.callback();
    await Promise.resolve();
    expect(h.sweeps()).toBe(1);
    lease[0]!.callback();
    expect(h.sweeps()).toBe(1);
    h.release();
    await Promise.resolve();
    await h.supervisor.stop();
    expect(lease[0]!.cleared).toBe(true);
  });

  test("a store without leases starts no lease timer", async () => {
    const h = supervisorWith([plain("lnk_0000000000000002", "child-b")], { now: NOW });
    h.supervisor.start();
    await h.supervisor.ensureStarted();
    expect(h.timers.filter(timer => timer.ms === LEASE_SWEEP_INTERVAL_MS)).toHaveLength(0);
    await h.supervisor.stop();
  });
});
