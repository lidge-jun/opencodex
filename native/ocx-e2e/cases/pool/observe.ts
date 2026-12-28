import assert from "node:assert/strict";
import { descendantsOf, presenceOf, readProcess, readProcessTable, type ProcessEntry } from "../../drive/process-table";
import { processKey } from "../../drive/tree";
import { assertCleanTeardown } from "../../drive/launch";
import type { TeardownReport } from "../../drive/protocol";

export function assertDispatches(actual: string[], expect: { dispatches: string[] }) {
  assert.deepEqual(actual, expect.dispatches, "unexpected physical dispatch sequence");
}

/** Keep the original parent even after a setsid child is adopted by the supervisor. */
export class TreeObserver {
  readonly seen = new Map<string, ProcessEntry>();
  constructor(readonly root: number) {}

  capture() {
    const tree = descendantsOf(this.root, readProcessTable());
    for (const entry of tree) if (!this.seen.has(processKey(entry))) this.seen.set(processKey(entry), entry);
    return tree;
  }

  observeReady(pid: number, detached?: number) {
    const tree = this.capture();
    const parent = tree.find(p => p.pid === pid);
    assert(parent, "ready process missing from engine tree");
    if (detached !== undefined) {
      const child = tree.find(p => p.pid === detached);
      assert(child && child.parentPid === pid && child.groupId === detached && child.groupId !== parent.groupId,
        "grandchild was not live in its own group");
    }
    return parent;
  }

  assertGone(report?: TeardownReport) {
    for (const entry of this.seen.values()) {
      assert(presenceOf(entry, readProcess(entry.pid)) !== "running", "surviving descendant " + processKey(entry));
    }
    if (report) {
      assert.equal(report.leftovers.length, 0, "engine left descendants for the supervisor");
      assertCleanTeardown("D12", report);
    }
  }
}
