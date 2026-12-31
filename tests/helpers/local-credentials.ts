import { expect, jest, spyOn, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { CREDENTIAL_FENCE_FILENAME } from "../../src/local-credentials/publication-fence";
import { rewriteInPlace } from "./rewrite-in-place";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "./remove-tree";

type Inventory = typeof import("../../src/local-credentials/inventory");
type Fixture = {
  home: string;
  codex: string;
  put(path: string, value: unknown): void;
  inventory: Inventory;
  publication: typeof import("../../src/local-credentials/generation");
  start(): ReturnType<Inventory["startLocalCredentialObservation"]>;
};

export async function withLocalCredentialFixture(work: (f: Fixture) => Promise<void>): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-lc-")));
  const home = join(root, "ocx");
  const codex = join(root, "codex");
  mkdirSync(home); mkdirSync(codex);
  const prior = { ocx: process.env.OPENCODEX_HOME, codex: process.env.CODEX_HOME };
  process.env.OPENCODEX_HOME = home; process.env.CODEX_HOME = codex;
  const ok = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => ok);
  setAsyncIcaclsRunnerForTests(async () => ok);
  let owner: { stop(): void } | undefined;
  try {
    const inventory = await import("../../src/local-credentials/inventory");
    const publication = await import("../../src/local-credentials/generation");
    await work({
      home, codex, inventory, publication,
      put: (path, value) => { writeFileSync(path, JSON.stringify(value), { mode: 0o600 }); },
      start: () => { owner = inventory.startLocalCredentialObservation(); return owner as ReturnType<typeof inventory.startLocalCredentialObservation>; },
    });
  } finally {
    owner?.stop();
    await flushConfigDirHardeningForTests();
    setIcaclsRunnerForTests(null); setAsyncIcaclsRunnerForTests(null);
    if (prior.ocx === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = prior.ocx;
    if (prior.codex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = prior.codex;
    removeTreeWithRetry(root);
  }
}

export async function generationOf(inventory: Inventory): Promise<string | undefined> {
  return (await inventory.collectLocalCredentials())?.generation;
}
export function waitForNewGeneration(inventory: Inventory, previous: string | undefined, timeout = 4_000): Promise<string> {
  return vi.waitUntil(async () => {
    const next = await generationOf(inventory);
    return next !== previous && next;
  }, { interval: 40, timeout });
}
export async function expectStableGeneration(inventory: Inventory, previous: string | undefined, windowMs = 1_500): Promise<void> {
  const deadline = performance.now() + windowMs;
  await vi.waitUntil(async () => {
    expect(await generationOf(inventory)).toBe(previous);
    return performance.now() >= deadline;
  }, { interval: 60, timeout: windowMs + 1_000 });
}
export async function settleGeneration(inventory: Inventory, quietMs = 500, timeout = 4_000): Promise<string | undefined> {
  let last = await generationOf(inventory);
  let quietSince = performance.now();
  await vi.waitUntil(async () => {
    const next = await generationOf(inventory);
    if (next !== last) { last = next; quietSince = performance.now(); }
    return performance.now() - quietSince >= quietMs;
  }, { interval: 50, timeout });
  return last;
}

type Listener = (event: string, name: string | null) => void;
type WatchFixture = Fixture & {
  auth: string;
  vault: string;
  sequence(): Promise<number | undefined>;
  listener(dir: string): Listener;
  dropped(): void;
  holdFence(work: () => void): void;
};

export async function withCredentialWatch(work: (f: WatchFixture) => Promise<void>, os = "darwin"): Promise<void> {
  await withLocalCredentialFixture(async f => {
    const auth = join(f.codex, "auth.json");
    const vault = join(f.codex, ".opencodex-native-main-profiles");
    f.put(auth, { OPENAI_API_KEY: "fixture-native-key" });
    mkdirSync(vault);
    const clockFile = join(f.home, "history.jsonl");
    writeFileSync(clockFile, "");
    rewriteInPlace(clockFile, "tick");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const live = new Map<fs.FSWatcher, { dir: string; listener: Listener }>();
    const spy = spyOn(fs, "watch").mockImplementation(((dir: string, _options: unknown, listener: Listener) => {
      const watcher = { on: () => watcher, close: () => live.delete(watcher) } as unknown as fs.FSWatcher;
      live.set(watcher, { dir, listener });
      return watcher;
    }) as unknown as typeof fs.watch);
    try {
      Object.defineProperty(process, "platform", { ...platform, value: os });
      jest.useFakeTimers();
      const owner = f.start();
      const sequence = async () => {
        const snapshot = await f.inventory.collectLocalCredentials();
        return snapshot && Number(snapshot.generation.split(":").at(-1));
      };
      expect(live.size).toBeGreaterThan(0);
      expect(await sequence()).toBe(0);
      await work({
        ...f, auth, vault, sequence,
        listener: dir => [...live.values()].find(w => w.dir === dir)!.listener,
        dropped() {
          for (const { dir, listener } of [...live.values()]) listener("change", basename(dir));
        },
        holdFence(callback) {
          const peer = new Database(join(f.home, CREDENTIAL_FENCE_FILENAME));
          try { peer.exec("BEGIN EXCLUSIVE"); callback(); }
          finally { peer.close(); }
        },
      });
      owner.stop();
      expect(live.size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
      spy.mockRestore();
      Object.defineProperty(process, "platform", platform);
    }
  });
}
