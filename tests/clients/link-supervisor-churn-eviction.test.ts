import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLinkSupervisor, inspectLinkSupervisorBookkeepingForTests } from "../../src/link/supervisor";
import type { SshChild, SshRunner } from "../../src/link/ssh-runner";
import type { LinkRecord, LinkStore } from "../../src/link/store";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

function makeHubLink(id: string, port = 19100): LinkRecord {
  return {
    id,
    alias: `${id}.example`,
    direction: "hub-initiated",
    hostKeyFingerprint: "SHA256:abcdefghijklmnop",
    tunnelPort: port,
    apiKeyId: `${id}-key`,
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

const tempDirs: string[] = [];

function createFixtureSupervisor(options: { manualKillExit?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ocx-link-churn-"));
  tempDirs.push(dir);
  let store: LinkStore = { version: 1, listenerPort: 19001, links: [] };
  const spawned: Array<{
    argv: string[];
    child: SshChild;
    resolveExit: (code: number) => void;
    stderrControl: { resolve: (text: string) => void };
    killed: { promise: Promise<void>; resolve: (value: void) => void };
  }> = [];

  const runner: SshRunner = {
    async run() { return { code: 0, stdout: "", stderr: "" }; },
    spawnTunnel(argv) {
      const exit = deferred<number>();
      const stderrDeferred = deferred<string>();
      const killed = deferred<void>();
      const child: SshChild = {
        pid: 5000 + spawned.length,
        argv: [...argv],
        exited: exit.promise,
        stderr: stderrDeferred.promise,
        kill: () => {
          killed.resolve();
          if (!options.manualKillExit) {
            exit.resolve(143);
            stderrDeferred.resolve("");
          }
        },
      };
      spawned.push({ argv: [...argv], child, resolveExit: exit.resolve, stderrControl: stderrDeferred, killed });
      return child;
    },
  };

  const supervisor = createLinkSupervisor({
    readStore: () => store,
    runner,
    setTimer: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearTimer: () => {},
    pidfileDir: dir,
    operationsJournalPath: join(dir, "ops.json"),
    readPidfile: () => null,
    writePidfile: () => {},
    removePidfile: () => {},
    killProcess: () => {},
    sshCapture: () => null,
  });

  return {
    supervisor,
    spawned,
    setLinks(links: LinkRecord[]) {
      store = { version: 1, listenerPort: 19001, links };
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) removeTreeWithRetry(dir);
  }
});

describe("LinkSupervisor churn eviction", () => {
  test("re-adding a churned link ID allocates a monotonic generation and ignores stale exit classification", async () => {
    const { supervisor, spawned, setLinks } = createFixtureSupervisor();
    const reusedId = "lnk_churn_reuse";
    setLinks([makeHubLink(reusedId)]);
    await supervisor.ensureStarted();

    const firstGen = supervisor.connectionGeneration(reusedId);
    expect(firstGen).toBeDefined();
    expect(spawned).toHaveLength(1);

    const firstItem = spawned[0]!;
    firstItem.resolveExit(255);
    await Promise.resolve();
    expect(supervisor.status()[0]?.pid).toBeNull();

    // Let the old child exit by itself, so the supervisor is still reading stderr.
    setLinks([]);
    await supervisor.reload();
    expect(supervisor.status()).toHaveLength(0);

    // Re-add the exact same link ID while the old child's stderr settles with a fatal host-key error.
    setLinks([makeHubLink(reusedId, 19105)]);
    await supervisor.reload();
    const secondGen = supervisor.connectionGeneration(reusedId);
    expect(secondGen).toBeDefined();
    expect(secondGen).not.toBe(firstGen);
    expect(spawned).toHaveLength(2);

    // Complete the delayed old exit AFTER re-adding the link ID.
    firstItem.stderrControl.resolve("Host key verification failed.");
    await Promise.resolve();

    const status = supervisor.status();
    expect(status).toHaveLength(1);
    expect(status[0]?.linkId).toBe(reusedId);
    expect(status[0]?.state).not.toEqual(expect.objectContaining({ kind: "failed" }));

    await supervisor.stop();
  });

  test("a removed link starts fresh when re-added while held", async () => {
    const { supervisor, spawned, setLinks } = createFixtureSupervisor();
    const record = makeHubLink("lnk_held_reuse");
    setLinks([record]);
    await supervisor.ensureStarted();
    const first = spawned[0]!;
    first.resolveExit(255);
    first.stderrControl.resolve("Host key verification failed.");
    await Promise.resolve();
    await Promise.resolve();
    expect(supervisor.status()[0]?.state).toMatchObject({ kind: "failed", reason: "hostkey" });

    const release = supervisor.holdLink(record.id);
    setLinks([]);
    await supervisor.reload();
    setLinks([record]);
    await supervisor.reload();
    expect(supervisor.status()[0]?.state).toEqual({ kind: "idle" });

    release();
    await supervisor.reload();
    expect(spawned).toHaveLength(2);
    await supervisor.stop();
  });

  test("evicts state across reload churn, holdLink, stopLink, and reconnect removal paths", async () => {
    const { supervisor, setLinks } = createFixtureSupervisor();
    await supervisor.ensureStarted();

    // Exercise holdLink, stopLink, reconnect, and removed links across reload.
    const tempId = "lnk_transient";
    setLinks([makeHubLink(tempId)]);
    await supervisor.reload();
    expect(supervisor.connectionGeneration(tempId)).toBeDefined();

    const releaseHold = supervisor.holdLink!(tempId);
    await supervisor.stopLink(tempId);
    await supervisor.reconnect(tempId);
    setLinks([]);
    await supervisor.reload();
    // While the hold is active, retired tunnel state is gone but its fence remains.
    expect(inspectLinkSupervisorBookkeepingForTests(supervisor)).toEqual({
      states: [],
      connectionNames: [],
      generations: [tempId],
      linkRevisions: [tempId],
      holds: [tempId],
      reconnects: [],
    });
    releaseHold();
    expect(inspectLinkSupervisorBookkeepingForTests(supervisor)).toEqual({
      states: [],
      connectionNames: [],
      generations: [],
      linkRevisions: [],
      holds: [],
      reconnects: [],
    });

    // Churn through distinct removed link IDs and keep only one live link.
    for (let i = 0; i < 300; i++) {
      setLinks([makeHubLink(`lnk_churn_${i}`)]);
      await supervisor.reload();
    }
    const survivor = "lnk_survivor";
    setLinks([makeHubLink(survivor)]);
    await supervisor.reload();

    const status = supervisor.status();
    expect(status).toHaveLength(1);
    expect(status[0]?.linkId).toBe(survivor);
    expect(supervisor.connectionGeneration("lnk_churn_0")).toBeUndefined();
    expect(supervisor.connectionGeneration(survivor)).toBeDefined();
    expect(inspectLinkSupervisorBookkeepingForTests(supervisor)).toEqual({
      states: [survivor],
      connectionNames: [survivor],
      generations: [survivor],
      linkRevisions: [],
      holds: [],
      reconnects: [],
    });

    setLinks([]);
    await supervisor.reload();
    expect(inspectLinkSupervisorBookkeepingForTests(supervisor)).toEqual({
      states: [],
      connectionNames: [],
      generations: [],
      linkRevisions: [],
      holds: [],
      reconnects: [],
    });

    await supervisor.stop();
  });

  test("retains generation fence while reconnect drains and prunes once removed", async () => {
    const { supervisor, spawned, setLinks } = createFixtureSupervisor({ manualKillExit: true });
    const linkId = "lnk_reconnecting";
    setLinks([makeHubLink(linkId)]);
    await supervisor.ensureStarted();
    const first = spawned[0]!;

    const reconnectPromise = supervisor.reconnect(linkId);
    await first.killed.promise;
    expect(inspectLinkSupervisorBookkeepingForTests(supervisor)).toMatchObject({
      generations: [linkId],
      reconnects: [linkId],
    });

    setLinks([]);
    first.resolveExit(143);
    first.stderrControl.resolve("");
    expect(await reconnectPromise).toBe(false);
    await supervisor.reload();
    expect(inspectLinkSupervisorBookkeepingForTests(supervisor)).toEqual({
      states: [],
      connectionNames: [],
      generations: [],
      linkRevisions: [],
      holds: [],
      reconnects: [],
    });

    await supervisor.stop();
  });
});
