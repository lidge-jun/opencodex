import { describe, expect, jest, test } from "bun:test";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expectStableGeneration, settleGeneration, waitForNewGeneration, withCredentialWatch, withLocalCredentialFixture } from "../helpers/local-credentials";
import { rewriteInPlace } from "../helpers/rewrite-in-place";

describe.skipIf(process.platform === "win32")("dropped credential events", () => {
  test("an identical replacement advances once", () => withCredentialWatch(async f => {
    const shadow = join(f.codex, "shadow.tmp");
    linkSync(f.auth, shadow);
    unlinkSync(f.auth);
    renameSync(shadow, f.auth);
    expect(await f.sequence()).toBeUndefined();
    f.dropped();
    f.dropped();
    expect(await f.sequence()).toBe(1);
  }));
  test("a restored ancestor advances once", () => withCredentialWatch(async f => {
    renameSync(f.codex, f.codex + "-moved");
    renameSync(f.codex + "-moved", f.codex);
    expect(await f.sequence()).toBe(0);
    f.dropped();
    expect(await f.sequence()).toBe(1);
  }));
  test("target creation, removal and empty ancestor replacement remain visible", () => withCredentialWatch(async f => {
    const config = join(f.home, "config.json");
    f.put(config, { providers: { a: { apiKey: "fixture-key" } } });
    f.dropped();
    expect(await f.sequence()).toBe(1);
    unlinkSync(config);
    f.dropped();
    expect(await f.sequence()).toBe(2);
    unlinkSync(f.auth);
    rmdirSync(f.vault);
    f.dropped();
    expect(await f.sequence()).toBe(3);
    renameSync(f.codex, f.codex + "-old");
    mkdirSync(f.codex);
    writeFileSync(join(f.codex, "history.jsonl"), "");
    f.dropped();
    expect(await f.sequence()).toBe(4);
  }));
  test("a dropped cleanup recovers a failed named creation", () => withCredentialWatch(async f => {
    const config = join(f.home, "config.json");
    f.put(config, []);
    f.listener(f.home)("rename", "config.json");
    expect(await f.sequence()).toBeUndefined();
    unlinkSync(config);
    f.dropped();
    expect(await f.sequence()).toBe(2);
  }));
  test("only vault changes advance, including a failed scan and its recovery", () => withCredentialWatch(async f => {
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(f.home, `runtime-${i}.json`), "{}");
      f.dropped();
      f.listener(f.codex)("change", basename(f.vault));
    }
    expect(await f.sequence()).toBe(0);
    const unknown = join(f.vault, "unknown.json");
    writeFileSync(unknown, "{}");
    for (let i = 0; i < 5; i++) f.dropped();
    expect(await f.sequence()).toBeUndefined();
    expect(JSON.parse(readFileSync(join(f.home, "local-credentials.json"), "utf8")).sequence).toBe(1);
    rewriteInPlace(unknown, "{}");
    unlinkSync(unknown);
    f.listener(f.codex)("change", basename(f.vault));
    expect(await f.sequence()).toBe(2);
  }));
  test("folder signals take precedence over matching ancestors and residue", () => withCredentialWatch(async f => {
    for (const [folder, child] of [["same", "same"], ["config.json.ocx.home", "deeper"]] as const) {
      const parent = join(f.home, folder);
      mkdirSync(join(parent, child), { recursive: true });
      const ancestors = new Map([[child, lstatSync(join(parent, child), { bigint: true })]]);
      const entry = { names: new Set(["auth.json"]), ancestors, stamps: new Map([["auth.json", { state: "absent" }]]) };
      const signal = () => f.inventory.credentialWatchEventAction(parent, entry, "change", folder);
      expect(signal()).toBe("ignore");
      writeFileSync(join(parent, "auth.json"), "{}");
      expect(signal()).toBe("reconcile");
      expect(signal()).toBe("ignore");
    }
  }));
  for (const os of ["darwin", "linux"]) {
    test(`a symlink withholds coverage until atomic replacement on ${os}`, () => withCredentialWatch(async f => {
      const original = f.auth + ".original";
      const notify = () => os === "darwin" ? f.dropped() : f.listener(f.codex)("rename", "auth.json");
      renameSync(f.auth, original);
      symlinkSync(original, f.auth);
      notify();
      expect(await f.sequence()).toBeUndefined();
      renameSync(original, f.auth);
      notify();
      expect(await f.sequence()).toBe(2);
      if (os === "linux") {
        f.listener(f.codex)("change", basename(f.vault));
        expect(await f.sequence()).toBe(3);
        expect(jest.getTimerCount()).toBe(0);
      }
    }, os));
  }
  for (const delay of [100, 1_000]) {
    test(`a silent write is found at ${delay} ms after install`, () => withCredentialWatch(async f => {
      jest.advanceTimersByTime(delay - 1);
      f.put(join(f.home, "config.json"), { model: "fixture" });
      expect(await f.sequence()).toBeUndefined();
      jest.advanceTimersByTime(1);
      expect(await f.sequence()).toBe(1);
      jest.advanceTimersByTime(1_000);
      expect(jest.getTimerCount()).toBe(0);
    }));
  }
  test("a burst and a startup check share one fence retry", () => withCredentialWatch(async f => {
    jest.advanceTimersByTime(950);
    f.holdFence(() => {
      for (let i = 0; i < 50; i++) {
        f.put(join(f.home, "config.json"), { model: `fixture-${i}` });
        f.listener(f.home)("change", "config.json");
      }
    });
    jest.advanceTimersByTime(50);
    expect(await f.sequence()).toBeUndefined();
    jest.advanceTimersByTime(50);
    expect(await f.sequence()).toBe(1);
  }));
  test("only live callbacks can advance or close observation", () => withCredentialWatch(async f => {
    const previous = f.listener(f.codex);
    previous("change", "auth.json");
    previous("change", null);
    expect(await f.sequence()).toBe(1);
    f.holdFence(() => f.listener(f.home)("change", "config.json"));
    expect(jest.getTimerCount()).toBe(3);
    f.listener(f.codex)("change", null);
    expect(await f.sequence()).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  }));
});

describe.skipIf(process.platform === "win32")("read-path credential hardening", () => {
  test("repeated reads of private files at their intended modes do not advance the local credential generation", async () => {
    await withLocalCredentialFixture(async f => {
      const accounts = join(f.home, "codex-accounts.json");
      f.put(accounts, {});
      chmodSync(f.home, 0o700);
      f.start();
      const before = await settleGeneration(f.inventory, 400);
      expect(before).toBeString();
      const store = await import("../../src/codex/account-store");
      const { loadConfig } = await import("../../src/config");
      for (let i = 0; i < 5; i++) {
        store.listCodexAccountIds();
        loadConfig();
      }
      await expectStableGeneration(f.inventory, before, 400);
      chmodSync(accounts, 0o600);
      expect(await waitForNewGeneration(f.inventory, before, 8_000)).toBeString();
    });
  }, 20_000); // Allow watcher startup and delayed delivery of the chmod event.

  test("a read still repairs a drifted file and directory mode", async () => {
    await withLocalCredentialFixture(async f => {
      const accounts = join(f.home, "codex-accounts.json");
      f.put(accounts, {});
      chmodSync(accounts, 0o644);
      chmodSync(f.home, 0o755);
      const store = await import("../../src/codex/account-store");
      store.listCodexAccountIds();
      expect(lstatSync(accounts).mode & 0o7777).toBe(0o600);
      expect(lstatSync(f.home).mode & 0o7777).toBe(0o700);
    });
  });
});
