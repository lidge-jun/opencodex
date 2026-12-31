import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { expectStableGeneration, generationOf, settleGeneration, waitForNewGeneration, withLocalCredentialFixture } from "../helpers/local-credentials";

const accountStoreUrl = new URL("../../src/codex/account-store.ts", import.meta.url).href;
const inventoryUrl = new URL("../../src/local-credentials/inventory.ts", import.meta.url).href;
const generationUrl = new URL("../../src/local-credentials/generation.ts", import.meta.url).href;
const fixtureCredential = { accessToken: "fixture-a", refreshToken: "fixture-r", expiresAt: 1, chatgptAccountId: "fixture" };
function child(code: string): string {
  const result = spawnSync(process.execPath, ["-e", code], { env: { ...process.env }, encoding: "utf8" });
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

test("add then remove returns zero with a different generation through the existing Codex store", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await f.inventory.collectLocalCredentials();
    const store = await import("../../src/codex/account-store");
    store.saveCodexAccountCredential("fixture", fixtureCredential);
    expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
    store.removeCodexAccountCredential("fixture");
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(0);
    expect(after?.generation).not.toBe(before?.generation);
  });
});
test("a provider key added and removed through central config persistence ends at zero with a new generation", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await f.inventory.collectLocalCredentials();
    const { getDefaultConfig, saveConfigPreservingClaudeCode } = await import("../../src/config");
    const config = getDefaultConfig();
    const provider = Object.values(config.providers)[0];
    if (!provider) throw new Error("Default config fixture requires a provider");
    provider.apiKey = "fixture-imported-key";
    saveConfigPreservingClaudeCode(config);
    expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
    delete provider.apiKey;
    saveConfigPreservingClaudeCode(config);
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(0);
    expect(after?.generation).not.toBe(before?.generation);
  });
});
test("a failed private key write remains counted until its compensating deletion is verified", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await f.inventory.collectLocalCredentials();
    const keys = await import("../../src/providers/api-key-resolve");
    let value: string | null = null;
    keys.setProviderKeychainEntryFactoryForTests(() => ({
      getPassword: () => value,
      setPassword: password => { value = password; throw new Error("fixture write failed after storing"); },
      deletePassword: () => { value = null; return true; },
    }));
    try {
      const entry = keys.providerKeychainEntry("fixture-provider/key");
      expect(() => entry.setPassword("fixture-secret")).toThrow("fixture write failed after storing");
      expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
      entry.deletePassword();
      const after = await f.inventory.collectLocalCredentials();
      expect(after?.count).toBe(0);
      expect(after?.generation).not.toBe(before?.generation);
    } finally { keys.setProviderKeychainEntryFactoryForTests(null); }
  });
});
test("another process add and remove invalidates the old generation even when final count is zero", async () => {
  await withLocalCredentialFixture(async f => {
    const owner = f.start();
    const before = await f.inventory.collectLocalCredentials();
    child(`const s = await import(${JSON.stringify(accountStoreUrl)}); s.saveCodexAccountCredential("fixture", ${JSON.stringify(fixtureCredential)}); s.removeCodexAccountCredential("fixture");`);
    owner.reconcile();
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(0);
    expect(after?.generation).not.toBe(before?.generation);
  });
});
test("separate status processes retain the stable token while the runtime observer stays alive", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const read = `const i = await import(${JSON.stringify(inventoryUrl)}); console.log(JSON.stringify(await i.collectLocalCredentials()));`;
    const one = JSON.parse(child(read)); const two = JSON.parse(child(read));
    expect(one.count).toBe(0);
    expect(two).toEqual(one);
  });
});
test("a dead observer cannot attest from surviving coordination metadata", async () => {
  await withLocalCredentialFixture(async f => {
    const previous = JSON.parse(child(`const i = await import(${JSON.stringify(inventoryUrl)}); i.startLocalCredentialObservation(); console.log(JSON.stringify(await i.collectLocalCredentials())); process.exit(0);`));
    expect(previous.count).toBe(0);
    expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
    f.start();
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(0);
    expect(after?.generation).not.toBe(previous.generation);
  });
});
test("a pending crash publication withholds zero and explicit restart changes epoch", async () => {
  await withLocalCredentialFixture(async f => {
    const owner = f.start();
    const before = await f.inventory.collectLocalCredentials();
    child(`const g = await import(${JSON.stringify(generationUrl)}); await g.publishCredentialAsync(async () => { process.exit(0); });`);
    expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
    owner.stop(); f.start();
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(0);
    expect(after?.generation).not.toBe(before?.generation);
  });
});
test("a compensated publication cannot reuse its earlier stable zero token", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await f.inventory.collectLocalCredentials();
    const path = join(f.codex, "auth.json");
    expect(() => f.publication.publishCredentialSync(() => {
      f.put(path, { OPENAI_API_KEY: "fixture" });
      unlinkSync(path);
      throw new Error("fixture publication rolled back");
    })).toThrow("fixture publication rolled back");
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(0);
    expect(after?.generation).not.toBe(before?.generation);
  });
});
test("external source changes and observer loss withhold attestation until explicit reconciliation", async () => {
  await withLocalCredentialFixture(async f => {
    const owner = f.start();
    const before = await f.inventory.collectLocalCredentials();
    f.put(join(f.codex, "auth.json"), { OPENAI_API_KEY: "fixture-external" });
    expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
    owner.reconcile();
    const after = await f.inventory.collectLocalCredentials();
    expect(after?.count).toBe(1);
    expect(after?.generation).not.toBe(before?.generation);
    owner.stop();
    expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
  });
});

test("status never attests a snapshot that raced an OAuth publication, even while another process holds the config lock", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await f.inventory.collectLocalCredentials();
    expect(before?.count).toBe(0);
    // The config mutation lock held elsewhere once made the publication ticket silently disappear.
    const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(join(f.home, "config-mutation.sqlite"))}, { create: true }); db.exec("BEGIN IMMEDIATE"); console.log("held"); await Bun.stdin.text();`],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      const reader = holder.stdout.getReader();
      let seen = "";
      while (!seen.includes("held")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("config lock holder exited early");
        seen += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      const { saveCredential } = await import("../../src/oauth/store");
      let racing: ReturnType<typeof f.inventory.collectLocalCredentials> | undefined;
      await f.publication.publishCredentialAsync(async () => {
        racing = f.inventory.collectLocalCredentials();
        await saveCredential("fixture-oauth", { access: "fixture-access", refresh: "fixture-refresh", expires: 1 });
      });
      const result = await racing;
      expect(result?.count).toBe(1);
      expect(result?.generation).not.toBe(before?.generation);
    } finally {
      holder.stdin.end();
      await holder.exited;
    }
  });
});

for (const reference of ["keychain:openai", "gcp-sa:openai/fixture-sa"] as const) {
  for (const observedFirst of [true, false]) {
    test(`an upgraded ${reference.split(":")[0]} reference stays counted after its provider loses it and deletion fails (${observedFirst ? "observer running" : "removed before any observer"})`, async () => {
      await withLocalCredentialFixture(async f => {
        const { getDefaultConfig, saveConfigPreservingClaudeCode } = await import("../../src/config");
        const config = getDefaultConfig();
        const provider = config.providers.openai;
        if (!provider) throw new Error("Default config fixture requires the openai provider");
        provider.apiKey = reference;
        // Written before this release: no credential metadata knows the account yet.
        f.put(join(f.home, "config.json"), config);
        if (observedFirst) {
          f.start();
          expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
        }
        const keys = await import("../../src/providers/api-key-resolve");
        keys.setProviderKeychainEntryFactoryForTests(() => ({
          getPassword: () => "fixture-secret",
          setPassword: () => {},
          deletePassword: () => { throw new Error("fixture store refused deletion"); },
        }));
        try {
          delete provider.apiKey;
          saveConfigPreservingClaudeCode(config);
          const account = reference.slice(reference.indexOf(":") + 1);
          expect(() => keys.providerKeychainEntry(account).deletePassword()).toThrow("fixture store refused deletion");
          if (!observedFirst) f.start();
          const after = await f.inventory.collectLocalCredentials();
          expect(after?.count).toBeGreaterThanOrEqual(1);
        } finally { keys.setProviderKeychainEntryFactoryForTests(null); }
      });
    });
  }
}

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a publication whose ticket cannot be persisted aborts before it changes any credential bytes", async () => {
  await withLocalCredentialFixture(async f => {
    // Leave coordination metadata behind without a live watcher, then make it unreplaceable.
    f.start().stop();
    const metadata = join(f.home, "local-credentials.json");
    const before = readFileSync(metadata);
    const auth = join(f.codex, "auth.json");
    let wrote = false;
    chmodSync(f.home, 0o500);
    try {
      expect(() => f.publication.publishCredentialSync(() => {
        wrote = true;
        f.put(auth, { OPENAI_API_KEY: "fixture-transient" });
        unlinkSync(auth);
      })).toThrow();
    } finally { chmodSync(f.home, 0o700); }
    expect(wrote).toBe(false);
    expect(existsSync(auth)).toBe(false);
    expect(readFileSync(metadata).equals(before)).toBe(true);
  });
});

function memoryKeychain(initial: Record<string, string>) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    factory: (_service: string, account: string) => ({
      getPassword: () => store.get(account) ?? null,
      setPassword: (value: string) => { store.set(account, value); },
      deletePassword: () => store.delete(account),
    }),
  };
}

test("restoring a keychain key to plaintext and then removing the plaintext returns the count to zero", async () => {
  await withLocalCredentialFixture(async f => {
    const keys = await import("../../src/providers/api-key-resolve");
    const { restoreProviderKeyFromKeychain } = await import("../../src/providers/key-store");
    const { getDefaultConfig, saveConfigPreservingClaudeCode } = await import("../../src/config");
    const keychain = memoryKeychain({ openai: "fixture-restored-secret" });
    keys.setProviderKeychainEntryFactoryForTests(keychain.factory);
    try {
      const config = getDefaultConfig();
      const provider = config.providers.openai;
      if (!provider) throw new Error("Default config fixture requires the openai provider");
      provider.apiKey = "keychain:openai";
      f.put(join(f.home, "config.json"), config);
      f.start();
      expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
      expect(restoreProviderKeyFromKeychain(config, "openai")).toEqual({ ok: true, restored: 1 });
      expect(keychain.store.size).toBe(0);
      expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
      delete provider.apiKey;
      saveConfigPreservingClaudeCode(config);
      expect((await f.inventory.collectLocalCredentials())?.count).toBe(0);
    } finally { keys.setProviderKeychainEntryFactoryForTests(null); }
  });
});

for (const observedFirst of [true, false]) {
  test(`a keychain secret deleted while its reference is still saved stops counting once the reference goes (${observedFirst ? "observer running" : "no observer yet"})`, async () => {
    await withLocalCredentialFixture(async f => {
      const keys = await import("../../src/providers/api-key-resolve");
      const { getDefaultConfig, saveConfigPreservingClaudeCode } = await import("../../src/config");
      const keychain = memoryKeychain({ openai: "fixture-secret" });
      keys.setProviderKeychainEntryFactoryForTests(keychain.factory);
      try {
        const config = getDefaultConfig();
        const provider = config.providers.openai;
        if (!provider) throw new Error("Default config fixture requires the openai provider");
        provider.apiKey = "keychain:openai";
        f.put(join(f.home, "config.json"), config);
        if (observedFirst) f.start();
        expect(keys.providerKeychainEntry("openai").deletePassword()).toBe(true);
        expect(keychain.store.size).toBe(0);
        // The saved reference still occupies a slot until it is removed.
        if (observedFirst) expect((await f.inventory.collectLocalCredentials())?.count).toBe(1);
        delete provider.apiKey;
        saveConfigPreservingClaudeCode(config);
        if (!observedFirst) f.start();
        expect((await f.inventory.collectLocalCredentials())?.count).toBe(0);
      } finally { keys.setProviderKeychainEntryFactoryForTests(null); }
    });
  });
}

test("the watch seam classifies direct, ancestor, identity, and failure cases deterministically", async () => {
  await withLocalCredentialFixture(async ({ inventory, home: dir }) => {
    const ancestor = join(dir, "ancestor");
    const foreign = join(dir, "foreign");
    mkdirSync(join(dir, "direct"));
    mkdirSync(foreign);
    writeFileSync(join(dir, "auth.json"), "{}");
    const ancestors = new Map<string, { dev: bigint; ino: bigint } | null>([["unverifiable", null]]);
    for (const name of ["ancestor", "ocx~1", "config.json.ocx.home"]) {
      mkdirSync(join(dir, name));
      ancestors.set(name, lstatSync(join(dir, name), { bigint: true }));
    }
    const same = ancestors.get("ancestor")!;
    const entry = { names: new Set(["auth.json", "direct"]), ancestors };
    const action = (event: string, name: string | null) => inventory.credentialWatchEventAction(dir, entry, event, name);
    for (const name of ["ancestor", "ocx~1", "config.json.ocx.home"]) {
      expect(action("change", name)).toBe("ignore");
      expect(action("change", name)).toBe("ignore");
      expect(action("rename", name)).toBe("reconcile");
    }
    for (const name of ["auth.json", "direct", "config.json.ocx.7.tmp", "unverifiable", "AUTH.JSON",
      "Auth.Json", "auth.json.", "Direct", "CONFIG.JSON.OCX.7.tmp", "AUTH~1.JSO"]) {
      expect(action("change", name)).toBe("reconcile");
      expect(action("rename", name)).toBe("reconcile");
    }
    expect(action("change", "foreign")).toBe("ignore");
    expect(action("rename", "unknown.tmp")).toBe("ignore");
    const overlapping = { names: new Set(["ancestor"]), ancestors };
    expect(inventory.credentialWatchEventAction(dir, overlapping, "change", "ancestor")).toBe("reconcile");
    expect(action("rename", "ANCESTOR")).toBe("reconcile");
    const upper = (() => { try { return lstatSync(join(dir, "ANCESTOR"), { bigint: true }); } catch { return null; } })();
    const sameDir = upper !== null && upper.dev === same.dev && upper.ino === same.ino;
    expect(action("change", "ANCESTOR")).toBe(sameDir ? "ignore" : "reconcile");
    // Keep the original allocated to prevent inode reuse.
    renameSync(ancestor, join(dir, "ancestor-aside"));
    mkdirSync(ancestor);
    expect(action("change", "ancestor")).toBe("reconcile");
    rmSync(ancestor, { recursive: true, force: true });
    expect(action("change", "ancestor")).toBe("reconcile");
    symlinkSync(foreign, ancestor, "junction");
    expect(action("change", "ancestor")).toBe("reconcile");
    unlinkSync(ancestor);
    expect(action("change", null)).toBe("fail");
    expect(action("rename", null)).toBe("fail");
  });
});

test("unmatched 8.3 short names resolve by identity against the install snapshot", async () => {
  await withLocalCredentialFixture(async ({ inventory, home: dir }) => {
    mkdirSync(join(dir, "longancestor"));
    writeFileSync(join(dir, "auth.json"), "{}");
    writeFileSync(join(dir, "localc~1.jso"), "{}");
    const ancestorStat = lstatSync(join(dir, "longancestor"), { bigint: true });
    const names = new Set(["auth.json", "config.json"]);
    const entry = {
      names, ancestors: new Map([["longancestor", ancestorStat]]),
      targetIdentities: new Map([...names].map(name => [name, inventory.watchEntryIdentity(dir, name)])),
    };
    expect(entry.targetIdentities.get("config.json")).toBe("absent");
    const action = (event: string, name: string) => inventory.credentialWatchEventAction(dir, entry, event, name);
    expect(action("change", "localc~1.jso")).toBe("ignore");
    expect(action("rename", "localc~2.tmp")).toBe("ignore");
    // LONGAN~1 resolves only on volumes with 8.3 names enabled.
    const alias = (() => { try { return lstatSync(join(dir, "LONGAN~1"), { bigint: true }); } catch { return null; } })();
    const resolvesToAncestor = alias !== null && alias.dev === ancestorStat.dev && alias.ino === ancestorStat.ino;
    expect(action("change", "LONGAN~1")).toBe("ignore");
    expect(action("rename", "LONGAN~1")).toBe(resolvesToAncestor ? "reconcile" : "ignore");
    linkSync(join(dir, "auth.json"), join(dir, "authjs~1.jso"));
    expect(action("change", "authjs~1.jso")).toBe("reconcile");
    unlinkSync(join(dir, "authjs~1.jso"));
    writeFileSync(join(dir, "config.json"), "{}");
    expect(action("rename", "config~1.jso")).toBe("reconcile");
    unlinkSync(join(dir, "config.json"));
    expect(action("rename", "config~1.jso")).toBe("ignore");
    unlinkSync(join(dir, "auth.json"));
    expect(action("rename", "auth~1.jso")).toBe("reconcile");
    writeFileSync(join(dir, "auth.json"), "{}");
    entry.targetIdentities.set("auth.json", inventory.watchEntryIdentity(dir, "auth.json"));
    expect(action("rename", "other~1")).toBe("ignore");
    renameSync(join(dir, "longancestor"), join(dir, "aside"));
    expect(action("change", "LONGAN~1")).toBe("reconcile");
  });
});

test("ordinary churn inside a watched ancestor does not re-arm the observer or advance the generation", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await generationOf(f.inventory);
    expect(before).toBeDefined();
    // Writes like runtime-port.json, journals, and this observer's own save tick the
    // ancestor's last-write time on Windows; that tick must not re-arm a reconcile.
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(join(f.home, `runtime-${i}.json`), "{}");
      if (i % 2 === 1) unlinkSync(join(f.home, `runtime-${i - 1}.json`));
    }
    await expectStableGeneration(f.inventory, before);
    // Suppression must not deafen the observer: a real target write still reconciles.
    f.put(join(f.home, "config.json"), { model: "fixture" });
    const revived = await waitForNewGeneration(f.inventory, before);
    expect(revived).toBeDefined();
    expect(revived).not.toBe(before);
  });
});

test.skipIf(process.platform === "win32")("the proxy's own usage and replay writes leave the observer idle", async () => {
  await withLocalCredentialFixture(async f => {
    const { appendUsageEntry } = await import("../../src/usage/log");
    // Created up front: a new file legitimately moves the folder's ctime, a chmod of it must not.
    writeFileSync(join(f.home, "usage.jsonl"), "", { mode: 0o600 });
    chmodSync(f.home, 0o700);
    f.start();
    const settled = await settleGeneration(f.inventory);
    expect(settled).toBeDefined();
    const before = lstatSync(f.home, { bigint: true }).ctimeNs;
    // Every request logs its usage, and the log rechecks its folder's mode once a second.
    for (let i = 0; i < 6; i += 1) {
      appendUsageEntry({ requestId: `observer-${i}`, timestamp: Date.now(), provider: "a", model: "m", status: 200, durationMs: 1, usageStatus: "reported" } as never);
    }
    expect(lstatSync(f.home, { bigint: true }).ctimeNs).toBe(before);
    await expectStableGeneration(f.inventory, settled);
    // The Antigravity replay snapshot is renamed into the same folder, which the observer ignores.
    // That rename moves the folder's ctime, so check for a folder chmod directly.
    const replay = await import("../../src/adapters/google-antigravity-replay");
    const chmodSpy = spyOn(await import("node:fs"), "chmodSync");
    replay.__resetAntigravityReplayCache();
    try {
      for (let i = 0; i < 3; i += 1) {
        replay.observeAntigravityReplay("gemini-3-pro", `observer-${i}`, [{ functionCall: { name: "f", args: { i } }, thoughtSignature: "sig-1234567890abcdef" }]);
        await replay.flushAntigravityReplay();
      }
      expect(chmodSpy.mock.calls.filter(([path]) => String(path) === f.home)).toEqual([]);
    } finally {
      chmodSpy.mockRestore();
      replay.__resetAntigravityReplayCache();
    }
    await expectStableGeneration(f.inventory, settled);
  });
});

test("a same-identity rename of a watched ancestor still advances the generation", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await generationOf(f.inventory);
    expect(before).toBeDefined();
    const moved = `${f.codex}-moved`;
    renameSync(f.codex, moved);
    renameSync(moved, f.codex);
    const after = await waitForNewGeneration(f.inventory, before);
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
  });
});

test("a direct target replacing itself with identical bytes still advances the generation", async () => {
  await withLocalCredentialFixture(async f => {
    f.start();
    const before = await generationOf(f.inventory);
    expect(before).toBeDefined();
    const auth = join(f.codex, "auth.json");
    const shadow = join(f.codex, "auth-shadow.tmp");
    f.put(auth, { OPENAI_API_KEY: "fixture-native-key" });
    const writeObserved = await waitForNewGeneration(f.inventory, before);
    expect(writeObserved).toBeDefined();
    const settled = await settleGeneration(f.inventory);
    expect(settled).toBeDefined();
    // Rebind the directory entry to the same inode: the bytes stay identical, so
    // only the observed event itself -- never content -- may advance coverage.
    linkSync(auth, shadow);
    unlinkSync(auth);
    renameSync(shadow, auth);
    const after = await waitForNewGeneration(f.inventory, settled);
    expect(after).toBeDefined();
    expect(after).not.toBe(settled);
    expect(readFileSync(auth, "utf8")).toBe(JSON.stringify({ OPENAI_API_KEY: "fixture-native-key" }));
  });
});

test("an unknown entry in the shared native-profile vault still reaches the observer", async () => {
  await withLocalCredentialFixture(async f => {
    const shared = join(f.codex, ".opencodex-native-main-profiles");
    expect(f.inventory.scanLocalCredentials().targets).toContain(shared);
    f.start();
    const before = await generationOf(f.inventory);
    expect(before).toBeDefined();
    mkdirSync(shared);
    const created = await waitForNewGeneration(f.inventory, before);
    expect(created).toBeDefined();
    // Let residual notifications from the mkdir drain: the ABA below must be
    // measured against a settled token, not one still racing earlier events.
    const settled = await settleGeneration(f.inventory);
    expect(settled).toBeDefined();
    const vectorBefore = f.inventory.scanLocalCredentials().vector;
    const unknown = join(shared, "unknown.json");
    writeFileSync(unknown, "{}");
    expect(await f.inventory.collectLocalCredentials()).toBeUndefined();
    unlinkSync(unknown);
    // The ABA pair leaves the vault listing -- and therefore the scan vector --
    // exactly as it was, so any advance can only come from observed events.
    expect(f.inventory.scanLocalCredentials().vector).toBe(vectorBefore);
    if (process.platform === "win32") {
      // On Windows the pair ticks the vault's parent and is itself observed, so
      // the previous token cannot be reused. Platforms that report no event for
      // this pair cannot force the advance, so this is a win32-only check, not a
      // platform-common verification.
      const after = await waitForNewGeneration(f.inventory, settled);
      expect(after).toBeDefined();
      expect(after).not.toBe(settled);
    } else {
      expect(await generationOf(f.inventory)).toBeDefined();
    }
  });
});
