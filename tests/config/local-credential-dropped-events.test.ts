import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { CREDENTIAL_FENCE_FILENAME } from "../../src/local-credentials/publication-fence";
import { withLocalCredentialFixture } from "../helpers/local-credentials";

/**
 * Under load macOS drops file events and sends every watcher a "change" that names only the watched
 * folder. These tests replace fs.watch, so no real event arrives and each signal is sent by hand.
 */
type Listener = (event: string, name: string | null) => void;
type Fixture = Parameters<Parameters<typeof withLocalCredentialFixture>[0]>[0];
const VAULT = ".opencodex-native-main-profiles";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const live = new Map<FSWatcher, { dir: string; listener: Listener }>();
const restore: Array<() => void> = [];
afterEach(() => { for (const undo of restore.splice(0)) undo(); live.clear(); });

const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Longer than the first look that follows each install, and than coarse file times. */
const START_CHECK_OVER_MS = 200;

function send(dir: string, name: string): void {
  for (const watcher of [...live.values()]) if (watcher.dir === dir) watcher.listener("change", name);
}
/** What macOS sends for dropped events: each watched folder, under its own name. */
function dropped(): void {
  for (const { dir, listener } of [...live.values()]) listener("change", basename(dir));
}
async function sequence(f: Fixture): Promise<number> {
  const snapshot = await f.inventory.collectLocalCredentials();
  expect(snapshot).toBeDefined();
  return Number(snapshot!.generation.split(":").at(-1));
}

/** Windows keeps its own watcher rules, and its file times are not usable for this. */
function droppedEventsTest(name: string, settle: boolean, run: (f: Fixture) => Promise<void>, os = "darwin"): void {
  test.skipIf(process.platform === "win32")(name, async () => {
    await withLocalCredentialFixture(async f => {
      Object.defineProperty(process, "platform", { ...platform, value: os });
      restore.push(() => Object.defineProperty(process, "platform", platform));
      const spy = spyOn(fs, "watch").mockImplementation(((dir: string, _options: unknown, listener: Listener) => {
        const watcher = { on: () => watcher, close: () => { live.delete(watcher); } } as unknown as FSWatcher;
        live.set(watcher, { dir, listener });
        return watcher;
      }) as unknown as typeof fs.watch);
      restore.push(() => spy.mockRestore());
      f.put(join(f.codex, "auth.json"), { OPENAI_API_KEY: "fixture-native-key" });
      mkdirSync(join(f.codex, VAULT));
      await later(20);
      f.start();
      expect(live.size).toBeGreaterThan(0);
      expect(await sequence(f)).toBe(0);
      if (settle) await later(START_CHECK_OVER_MS);
      await run(f);
    });
  });
}

droppedEventsTest("a dropped identical-bytes replacement advances the generation once", true, async f => {
  const auth = join(f.codex, "auth.json");
  linkSync(auth, join(f.codex, "shadow.tmp"));
  unlinkSync(auth);
  renameSync(join(f.codex, "shadow.tmp"), auth);
  expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
  dropped();
  expect(await sequence(f)).toBe(1);
  dropped();
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("a dropped rename of an ancestor away and back advances the generation", true, async f => {
  renameSync(f.codex, `${f.codex}-moved`);
  renameSync(`${f.codex}-moved`, f.codex);
  expect(await sequence(f)).toBe(0);
  dropped();
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("a dropped replacement of an ancestor advances the generation when no target exists", true, async f => {
  unlinkSync(join(f.codex, "auth.json"));
  rmdirSync(join(f.codex, VAULT));
  dropped();
  expect(await sequence(f)).toBe(1);
  mkdirSync(`${f.codex}-new`);
  renameSync(f.codex, `${f.codex}-old`);
  renameSync(`${f.codex}-new`, f.codex);
  // A write inside moves both times, so only the folder's identity still shows the replacement.
  writeFileSync(join(f.codex, "history.jsonl"), "");
  dropped();
  expect(await sequence(f)).toBe(2);
});

droppedEventsTest("dropped creations and removals of a target are both seen", true, async f => {
  const config = join(f.home, "config.json");
  f.put(config, { providers: { a: { apiKey: "fixture-key" } } });
  dropped();
  expect(await sequence(f)).toBe(1);
  unlinkSync(config);
  dropped();
  expect(await sequence(f)).toBe(2);
});

droppedEventsTest("the signal alone, or with unrelated writes, leaves the generation unchanged", true, async f => {
  for (let i = 0; i < 5; i += 1) {
    writeFileSync(join(f.home, `runtime-${i}.json`), "{}");
    dropped();
    // The parent's watcher gets the vault's signal under the vault's name, which is a target.
    send(f.codex, VAULT);
  }
  expect(await sequence(f)).toBe(0);
  writeFileSync(join(f.codex, VAULT, "unknown.json"), "{}");
  unlinkSync(join(f.codex, VAULT, "unknown.json"));
  send(f.codex, VAULT);
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("repeated signals during a failing scan count its cause once", true, async f => {
  const recorded = () => JSON.parse(readFileSync(join(f.home, "local-credentials.json"), "utf8")).sequence;
  const unknown = join(f.codex, VAULT, "unknown.json");
  writeFileSync(unknown, "{}");
  for (let i = 0; i < 5; i += 1) dropped();
  expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
  expect(recorded()).toBe(1);
  unlinkSync(unknown);
  dropped();
  expect(await sequence(f)).toBe(2);
});

droppedEventsTest("a named event on a target file always advances the generation", true, async f => {
  send(f.codex, "auth.json");
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("the signal is recognised when the folder's own name also has another meaning", true, async f => {
  // One folder contains an ancestor with the same name; the other is named like write residue.
  for (const [folder, child] of [["same", "same"], ["config.json.ocx.home", "deeper"]] as const) {
    const parent = join(f.home, folder);
    mkdirSync(join(parent, child), { recursive: true });
    const { dev, ino } = lstatSync(join(parent, child), { bigint: true });
    const entry = {
      names: new Set(["auth.json"]), ancestors: new Map([[child, { dev, ino }]]), stamps: new Map([["auth.json", { state: "absent" }]]),
    };
    const signal = () => f.inventory.credentialWatchEventAction(parent, entry, "change", folder);
    expect(signal()).toBe("ignore");
    writeFileSync(join(parent, "auth.json"), "{}");
    expect(signal()).toBe("reconcile");
    expect(signal()).toBe("ignore");
  }
});

droppedEventsTest("other platforms still advance on every event of a target folder", true, async f => {
  send(f.codex, VAULT);
  expect(await sequence(f)).toBe(1);
}, "linux");

droppedEventsTest("a write before the event stream runs is found without any event", false, async f => {
  f.put(join(f.home, "config.json"), { model: "fixture" });
  expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
  await later(START_CHECK_OVER_MS);
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("a write before a slow event stream runs is found by the second look", true, async f => {
  f.put(join(f.home, "config.json"), { model: "fixture" });
  await later(START_CHECK_OVER_MS);
  expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
  await later(1_000);
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("a burst of events while a peer holds the fence does not end the observation", true, async f => {
  const config = join(f.home, "config.json");
  // A second connection holds the fence the way another process does.
  const peer = new Database(join(f.home, CREDENTIAL_FENCE_FILENAME));
  try {
    peer.exec("BEGIN EXCLUSIVE");
    for (let i = 0; i < 50; i += 1) {
      f.put(config, { model: `fixture-${i}` });
      send(f.home, "config.json");
    }
  } finally { peer.close(); }
  expect(live.size).toBeGreaterThan(0);
  await later(START_CHECK_OVER_MS);
  expect(await sequence(f)).toBe(1);
});

droppedEventsTest("a look after an install leaves a pending retry alone", true, async f => {
  const config = join(f.home, "config.json");
  // The second look comes 1 s after the install, so this retry is pending then.
  await later(740);
  const peer = new Database(join(f.home, CREDENTIAL_FENCE_FILENAME));
  try {
    peer.exec("BEGIN EXCLUSIVE");
    f.put(config, { model: "fixture" });
    send(f.home, "config.json");
  } finally { peer.close(); }
  await later(START_CHECK_OVER_MS);
  expect(await sequence(f)).toBe(1);
});
