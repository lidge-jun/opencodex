import { expect, test } from "bun:test";
import { descendantReaper } from "../../src/adapters/agy-acp/descendants";
import { AgyAcpTreeCleanupError } from "../../src/adapters/agy-acp/process";

function tree() {
  const leader = { pid: 101, group: 101, parent: process.pid, start: "1" };
  const helper = { pid: 102, group: 101, parent: 101, start: "2" };
  const detached = { pid: 103, group: 103, parent: 102, start: "3" };
  const rows = new Map([leader, helper, detached].map(node => [node.pid, node]));
  const killed: number[] = [];
  const closed: number[] = [];
  const inspector: Parameters<typeof descendantReaper>[1] = {
    entry: id => rows.get(id),
    children: id => [...rows.values()].filter(node => node.parent === id).map(node => node.pid),
    bind: (id, verify) => {
      if (!verify()) return { kind: "refused", reason: "lost parent" };
      return { kind: "bound", handle: {
        terminate: () => { killed.push(id); rows.delete(id); return "terminated"; },
        close: () => { closed.push(id); },
      } };
    },
  };
  return { rows, leader, helper, detached, inspector, killed, closed };
}

test("AGY observes a late detached fork during grace and releases the handle after adoption", async () => {
  const { rows, leader, detached, inspector, killed, closed } = tree();
  rows.delete(detached.pid);
  const ready = Promise.withResolvers<void>();
  const bind = inspector.bind;
  inspector.bind = (id, verify) => { ready.resolve(); return bind(id, verify); };
  await descendantReaper(leader.pid, inspector)(async () => {
    rows.set(detached.pid, detached);
    await Promise.race([ready.promise, Bun.sleep(1000)]);
    rows.delete(leader.pid);
    rows.set(detached.pid, { ...detached, parent: 1 });
  });
  expect(killed).toEqual([detached.pid]);
  expect(closed).toEqual(killed);
});

test("AGY never binds below an exited or reused leader", async () => {
  for (const exited of [true, false]) {
    const { leader, rows, inspector, killed } = tree();
    const reap = descendantReaper(leader.pid, inspector);
    if (exited) rows.delete(leader.pid);
    else rows.set(leader.pid, { ...leader, start: "replacement" });
    await reap(async () => {});
    expect(killed).toEqual([]);
  }
});

test("AGY refuses unproven detached descendants without signalling a replacement", async () => {
  for (const reason of ["reparent", "reused", "unsupported", "denied"]) {
    const { leader, helper, detached, rows, inspector, killed } = tree();
    const bind = inspector.bind;
    inspector.bind = (id, verify) => {
      if (reason === "unsupported" || reason === "denied") return { kind: reason === "denied" ? "refused" : "unsupported", reason };
      rows.set(helper.pid, reason === "reparent" ? { ...helper, parent: 1 } : { ...helper, start: "replacement" });
      return bind(id, verify);
    };
    let reaped = false;
    await expect(descendantReaper(leader.pid, inspector)(async () => { reaped = true; })).rejects.toBeInstanceOf(AgyAcpTreeCleanupError);
    expect(reaped).toBe(true);
    expect(killed).toEqual([]);
    expect(rows.get(detached.pid)).toEqual(detached);
  }
});

test("AGY closes bound handles even when the original group reap fails", async () => {
  const { leader, detached, inspector, closed } = tree();
  await expect(descendantReaper(leader.pid, inspector)(async () => { throw new AgyAcpTreeCleanupError(); })).rejects.toBeInstanceOf(AgyAcpTreeCleanupError);
  expect(closed).toEqual([detached.pid]);
});

test("AGY rechecks refused descendants after group teardown and accepts only a proven exit", async () => {
  for (const outcome of ["exit", "replacement", "unreadable"]) {
    const { leader, helper, detached, rows, inspector, killed } = tree();
    const bind = inspector.bind;
    inspector.bind = (id, verify) => {
      rows.delete(helper.pid);
      return bind(id, verify);
    };
    const result = descendantReaper(leader.pid, inspector)(async () => {
      if (outcome === "exit") rows.delete(detached.pid);
      else if (outcome === "replacement") rows.set(detached.pid, { ...detached, start: "4" });
      else inspector.entry = () => { throw new Error("unreadable process status"); };
    });
    if (outcome === "unreadable") await expect(result).rejects.toBeInstanceOf(AgyAcpTreeCleanupError);
    else await result;
    expect(killed).toEqual([]);
  }
});
