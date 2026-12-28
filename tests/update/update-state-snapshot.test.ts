import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStateSnapshot, markStateSnapshotSwapped, readSnapshotManifest } from "../../src/update/state-snapshot.mjs";
import { restoreState } from "../../src/update/state-restore.mjs";
import { restoreNpmStateAfterRollback, retireNpmStateSnapshotIfHealthy } from "../../src/update/npm-state-snapshot.mjs";
import { RESTORABLE_STATE_STORES } from "../../src/update/state-snapshot-registry.mjs";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../../src/update/pre-contract-stores.mjs";

let root: string;
let home: string;
let codexHome: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-state-snapshot-"));
  home = join(root, "ocx"); codexHome = join(root, "codex"); userHome = join(root, "user");
  for (const dir of [home, codexHome, userHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const roots = () => ({ "codex-home": codexHome, "user-home": userHome });
const write = (path: string, value: unknown, mode = 0o600) => {
  if (path.endsWith("config.json") && value && typeof value === "object" && !Array.isArray(value)
    && !Object.hasOwn(value, "defaultProvider") && value.providers && typeof value.providers === "object" && Object.hasOwn(value.providers, "mine")) {
    value = { ...value, defaultProvider: "mine" };
  }
  mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(value) + "\n", { mode });
};
const contract = { version: "2.100.0", buildSha: "a".repeat(40), reads: { ...PRE_CONTRACT_READS, config: [1, 2], "client-link-state": [1, 1], "link-child-state": [1, 1] } };
const manifestWith = (overrides: Record<string, unknown> = {}) => {
  const stores = Object.fromEntries(Object.entries(PRE_CONTRACT_HOME).map(([id, row]) => [id, {
    format: row.format, minReader: row.format, kind: row.kind === "derived" ? "derived" : "credential", rollback: row.kind === "derived" ? "rebuild" : "never",
  }]));
  stores.config = { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" };
  for (const store of RESTORABLE_STATE_STORES) stores[store.id] = { format: 1, minReader: 1, kind: "authoritative", rollback: "restore" };
  Object.assign(stores, overrides);
  return { schema: 1, homeId: "home-id-1", writtenBy: { version: "3.0.0", engine: "ts" }, stores };
};

function seed() {
  write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, apiKeys: [{ id: "old", key: "old" }], pausedCodexAccountIds: ["old"], userPreference: "before" });
  write(join(home, "state-manifest.json"), manifestWith());
  write(join(home, "link/client-link.json"), { linkId: "lnk_0123456789abcdef", alias: "child", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
  const childKey = "child-link-key";
  mkdirSync(join(home, "child"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "child/link-key"), childKey + "\n", { mode: 0o600 });
  write(join(home, "child/state.json"), { linkId: "lnk_0123456789abcdef", tokenFingerprint: createHash("sha256").update(childKey).digest("hex") });
  write(join(home, "auth.json"), { accessToken: "newer" });
  write(join(home, "codex-accounts.json"), { account: "newer" });
  write(join(home, "spend-ledger.jsonl"), { spent: 1 });
  write(join(home, "reset-credit-auto-redeem.json"), { used: 1 });
}

describe("U-06 Node state snapshots", () => {
  test("runs through plain Node without importing Bun or TypeScript", () => {
    const script = `import { createStateSnapshot } from ${JSON.stringify(new URL("../../src/update/state-snapshot.mjs", import.meta.url).href)}; console.log(typeof createStateSnapshot)`;
    const result = spawnSync(process.platform === "win32" ? "node.exe" : "node", ["--input-type=module", "-e", `${script}; console.log(Boolean(process.versions.bun))`], { env: { ...process.env }, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("function\nfalse");
  });

  test("copies only config, manifest, and registered restore rows with hashes and modes", () => {
    seed();
    const result = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0001" });
    const manifest = readSnapshotManifest(result.path) as any;
    expect(result.relativePath).toBe("backups/update-attempt-0001");
    expect(manifest.entries.map((entry: any) => entry.source)).toContain("config.json");
    expect(manifest.entries.map((entry: any) => entry.source)).toContain("state-manifest.json");
    expect(manifest.entries.map((entry: any) => entry.source)).toContain("link/client-link.json");
    expect(manifest.entries.map((entry: any) => entry.source)).not.toContain("auth.json");
    expect(manifest.entries.map((entry: any) => entry.source)).not.toContain("codex-accounts.json");
    expect(manifest.entries.map((entry: any) => entry.source)).not.toContain("spend-ledger.jsonl");
    expect(manifest.entries.filter((entry: any) => entry.present !== false).every((entry: any) => entry.size > 0 && /^[a-f0-9]{64}$/.test(entry.sha256))).toBe(true);
    // Windows has no permission bits; the copy there is protected by its ACL.
    if (process.platform !== "win32") expect(statSync(join(result.path, "files/opencodex-home/config.json")).mode & 0o777).toBe(0o600);
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0001" })).toThrow();
  });

  test("retires cold successful snapshots and bounds the retained attempts", () => {
    seed();
    for (let index = 0; index < 4; index += 1) {
      const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: `cold-${String(index).padStart(4, "0")}` });
      retireNpmStateSnapshotIfHealthy(snapshot, { mayRestoreService: false, mayStopRuntime: true, stopAttempted: false, runtimeLiveness: "dead" });
    }
    expect(readdirSync(join(home, "backups"))).toEqual(["update-cold-0003"]);
  });

  const take = (attemptId: string, swapped = true) => {
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId });
    if (swapped) markStateSnapshotSwapped(snapshot);
    return snapshot;
  };
  const cold = { mayRestoreService: false, mayStopRuntime: true, stopAttempted: false, runtimeLiveness: "dead" };
  const kept = () => readdirSync(join(home, "backups")).sort();

  test.each([
    ["a recovery is pending", { ...cold }, true],
    ["the restarted proxy does not answer", { ...cold, stopAttempted: true }, false],
    ["the liveness of the restarted proxy is unknown", { ...cold, stopAttempted: true, runtimeLiveness: "unknown" }, false],
    ["a managed service does not run, even without a stop", { ...cold, mayRestoreService: true }, false],
    ["a pending recovery meets a live proxy", { ...cold, stopAttempted: true, runtimeLiveness: "live" }, true],
    ["another owner holds the runtime", { ...cold, mayStopRuntime: false, runtimeLiveness: "live" }, false],
  ])("keeps the snapshot while %s", (_name, outcome, recoveryPending) => {
    seed();
    const snapshot = Object.assign(take("needed-0001"), { recoveryPending });
    retireNpmStateSnapshotIfHealthy(snapshot, outcome);
    for (const id of ["later-0001", "later-0002", "later-0003"]) retireNpmStateSnapshotIfHealthy(take(id), cold);
    expect(kept()).toEqual(["update-later-0003", "update-needed-0001"]);
    expect(readSnapshotManifest(snapshot.path).attemptId).toBe("needed-0001");
  });

  test("a failed restore keeps its snapshot through later updates", () => {
    seed();
    const snapshot = take("needed-0002");
    writeFileSync(join(home, "child/link-key"), "rotated-child-key\n", { mode: 0o600 });
    expect(restoreNpmStateAfterRollback({ snapshot, home, roots: roots() })).toMatchObject({ keepRejected: true, result: { ok: false } });
    expect(restoreNpmStateAfterRollback({ snapshot: null, home, roots: roots() })).toMatchObject({ keepRejected: true, result: { ok: false } });
    for (const id of ["later-0001", "later-0002"]) retireNpmStateSnapshotIfHealthy(take(id), cold);
    expect(kept()).toEqual(["update-later-0002", "update-needed-0002"]);
  });

  test.each([["the manifest", 1], ["the completion fence", 2]])("an updater killed before it writes %s leaves nothing behind after the next update", (_name, call) => {
    seed();
    const source = JSON.stringify(new URL("../../src/update/state-snapshot.mjs", import.meta.url).href);
    // Every copy is written by the time the clock is read for the first time.
    const script = `import { createStateSnapshot } from ${source}; let calls = 0;
      createStateSnapshot({ home: ${JSON.stringify(home)}, attemptId: "killed-0001", now: () => { if (++calls === ${call}) process.kill(process.pid, "SIGKILL"); return ""; } });`;
    const run = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true });
    expect(run.status, run.stderr).not.toBe(0);
    const killed = join(home, "backups/update-killed-0001");
    expect(existsSync(join(killed, "files/opencodex-home/config.json"))).toBe(true);
    expect(() => readSnapshotManifest(killed)).toThrow();
    retireNpmStateSnapshotIfHealthy(take("whole-0001"), cold);
    expect(kept()).toEqual(["update-whole-0001"]);
  });

  test("snapshots whose updater died before the new package went live do not pile up", () => {
    seed();
    for (const id of ["unswapped-0001", "unswapped-0002", "unswapped-0003"]) expect(readSnapshotManifest(take(id, false).path).attemptId).toBe(id);
    expect(kept()).toEqual(["update-unswapped-0003"]);
    take("swapped-0001");
    retireNpmStateSnapshotIfHealthy(take("whole-0001"), cold);
    expect(kept()).toEqual(["update-swapped-0001", "update-whole-0001"]);
  });

  test("retiring after the update lease was released leaves the attempt of another updater alone", () => {
    seed();
    const first = take("first-0001"), second = take("second-0001");
    // The other updater is still copying, then has finished its snapshot, and then swaps.
    const other = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "other-0001", now: () => { retireNpmStateSnapshotIfHealthy(first, cold); return ""; } });
    expect(kept()).toEqual(["update-first-0001", "update-other-0001", "update-second-0001"]);
    retireNpmStateSnapshotIfHealthy(second, cold);
    expect(kept()).toEqual(["update-other-0001", "update-second-0001"]);
    markStateSnapshotSwapped(other);
    expect(readSnapshotManifest(other.path).attemptId).toBe("other-0001");
  });

  test("retiring keeps the retired attempt itself when the clock went back", () => {
    seed();
    const older = take("clock-0001");
    retireNpmStateSnapshotIfHealthy(older, cold);
    utimesSync(older.path, new Date(4e12), new Date(4e12));
    retireNpmStateSnapshotIfHealthy(take("clock-0002"), cold);
    expect(kept()).toEqual(["update-clock-0002"]);
  });

  test("a snapshot that could not be completed keeps no copies of user state and does not pile up", () => {
    seed();
    const secret = join(home, "link/client-link.json");
    rmSync(secret); mkdirSync(secret); // config.json is copied before this entry is refused
    for (const id of ["broken-0001", "broken-0002", "broken-0003", "broken-0004"]) {
      expect(() => take(id)).toThrow(/not a regular file/);
      expect(readdirSync(join(home, "backups", "update-" + id))).toEqual(["update-snapshot-fence.json"]);
    }
    expect(JSON.parse(readFileSync(join(home, "backups/update-broken-0004/update-snapshot-fence.json"), "utf8"))).toMatchObject({ attemptId: "broken-0004", state: "incomplete" });
    expect(kept()).toEqual(["update-broken-0004"]);
    rmSync(secret, { recursive: true });
    retireNpmStateSnapshotIfHealthy(take("whole-0001"), cold);
    expect(kept()).toEqual(["update-whole-0001"]);
  });

  test("never overwrites the first clean snapshot on a retry", () => {
    seed();
    const first = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0002" });
    const firstHash = readSnapshotManifest(first.path).entries.find((entry: any) => entry.source === "config.json").sha256;
    write(join(home, "config.json"), { changed: true });
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0002" })).toThrow();
    const after = readSnapshotManifest(first.path).entries.find((entry: any) => entry.source === "config.json").sha256;
    expect(after).toBe(firstHash);
  });

  test("write failure leaves no accepted complete snapshot", () => {
    seed();
    writeFileSync(join(home, "backups"), "not-a-directory");
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0003" })).toThrow();
  });

  test("preserves current readable config and newer credentials while restoring idempotently", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0004" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated" } }, apiKeys: [{ id: "new", key: "new" }], pausedCodexAccountIds: ["new"], userPreference: "edited-during-probation" });
    write(join(home, "auth.json"), { accessToken: "rotated" });
    write(join(home, "codex-accounts.json"), { account: "rotated" });
    const restored = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(restored.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8"))).toMatchObject({ userPreference: "edited-during-probation", providers: { mine: { apiKey: "rotated" } } });
    expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))).toEqual({ accessToken: "rotated" });
    expect(JSON.parse(readFileSync(join(home, "codex-accounts.json"), "utf8"))).toEqual({ account: "rotated" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
  });

  test("restores a same-format corrupted registered file and preserves its live bytes in the attempt", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005a" });
    write(join(home, "link/client-link.json"), { linkId: "lnk_0123456789abcdef", alias: "corrupted-by-N", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
    const result = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "link/client-link.json"), "utf8")).linkId).toBe("lnk_0123456789abcdef");
    expect(existsSync(join(snapshot.path, "live/opencodex-home/link/client-link.json"))).toBe(true);
  });

  test("fails closed when the current Child key no longer matches the snapshotted Child state", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005n" });
    writeFileSync(join(home, "child/link-key"), "rotated-child-key\n", { mode: 0o600 });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(JSON.parse(readFileSync(join(home, "child/state.json"), "utf8")).tokenFingerprint).toBe(createHash("sha256").update("child-link-key").digest("hex"));
  });

  test("restores a client-initiated link that has no native Child state", () => {
    seed();
    rmSync(join(home, "child/state.json"));
    write(join(home, "link/child-initiated.json"), { linkId: "lnk_0123456789abcdef", initiatedBy: "client" });
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005p" });
    write(join(home, "link/client-link.json"), { linkId: "lnk_0123456789abcdef", alias: "replaced", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "link/client-link.json"), "utf8")).linkId).toBe("lnk_0123456789abcdef");
    rmSync(join(home, "link/client-link.json"));
    rmSync(join(home, "link/child-initiated.json"));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/live connection evidence/);
  });

  test("restores a native Child home without client-link sidecar state", () => {
    seed();
    rmSync(join(home, "link/client-link.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005-native" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(existsSync(join(home, "child/state.json"))).toBe(true);
  });

  test("removes a restore-registered file created after the snapshot", () => {
    seed();
    rmSync(join(home, "child/state.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005i" });
    write(join(home, "child/state.json"), { linkId: "created-by-N" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(existsSync(join(home, "child/state.json"))).toBe(false);
  });

  test("restores incompatible config from the snapshot while keeping current API keys", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005b" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated", headers: { "x-dsh-auth-token": "new-header-secret" } } }, apiKeys: [{ id: "new", key: "new" }], pausedCodexAccountIds: ["new"],
      codexAccounts: [{ id: "new-account" }], quotaResetNotify: { webhookUrl: "https://new.example/hook" }, userPreference: "N-change",
    });
    const result = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8"))).toMatchObject({
      userPreference: "before", providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated", headers: { "x-dsh-auth-token": "new-header-secret" } } }, apiKeys: [{ id: "new", key: "new" }],
      codexAccounts: [{ id: "new-account" }], quotaResetNotify: { webhookUrl: "https://new.example/hook" },
    });
  });

  test("fails closed for strict spend and subscription policies", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005-policy-strict" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      spend: { root: { maxTokens: 1000, futureBudget: 50 } },
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/spend/);
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      codexFailureWindow: "future-policy", codexPinnedTransientPolicy: "future-policy", codexReserveMigration: Number.MAX_SAFE_INTEGER + 1,
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/codex/);
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", headers: { Authorization: "Bearer synthetic" } } } });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/headers/);
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } }, chatgptDesktop: { spendCredits: false, futureConsent: true } });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/chatgptDesktop/);
    write(join(home, "config.json"), { proxy: { broken: true }, pool: { kernel: "bad" }, routingProfiles: { broken: { candidates: [] } } });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/proxy|pool|routingProfiles/);
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      spend: { root: { maxTokens: Number.MAX_SAFE_INTEGER + 1 }, identity: { maxTokens: 1000 } },
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/spend/);
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      subscriptionReserve: { soft: 0.9, hard: 0.8, futurePolicy: true },
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/subscriptionReserve/);
  });

  test("keeps the current provider endpoint with rotated credentials", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005m" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://new.example/v1", authMode: "key", apiKey: "rotated", githubCopilotHost: "https://new.ghe.example", anthropicOAuthInstance: "anthropic2" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    const result = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).providers.mine).toMatchObject({
      adapter: "openai", baseUrl: "https://new.example/v1", authMode: "key", apiKey: "rotated", githubCopilotHost: "https://new.ghe.example", anthropicOAuthInstance: "anthropic2",
    });
  });

  test("keeps defaultProvider aligned with providers retained during restore", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005n" });
    write(join(home, "config.json"), { defaultProvider: "beta", providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).defaultProvider).toBe("beta");
  });

  test("fails closed for a provider field absent from the older snapshot contract", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005o" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated", futureRoutingMode: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/cannot prove compatible/);
  });

  test("fails closed when current routing sections reference a deleted provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005p" });
    write(join(home, "config.json"), {
      defaultProvider: "beta",
      providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } },
      customModels: [{ provider: "alpha", modelId: "old-model" }],
      routingProfiles: { old: { candidates: [{ provider: "alpha", model: "old-model" }] } },
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/removed provider/);
  });

  test("keeps readable legacy selectors for providers removed during probation", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005p-readable" });
    write(join(home, "config.json"), {
      defaultProvider: "mine",
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated" } },
      subagentModels: ["gone/model"],
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).subagentModels).toEqual(["gone/model"]);
  });

  test("fails closed when a combo target references a deleted provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005r" });
    write(join(home, "config.json"), {
      defaultProvider: "beta",
      providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } },
      combos: { route: { targets: [{ provider: "alpha", model: "old-model" }] } },
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/removed provider/);
  });

  test("fails closed when a combo decision model references a deleted provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005t" });
    write(join(home, "config.json"), {
      defaultProvider: "beta",
      providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } },
      combos: { route: { strategy: "jev", targets: [{ provider: "beta", model: "model" }], decisionModel: "alpha/removed-model" } },
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/removed provider/);
  });

  test("does not resurrect a deleted defaultProvider", () => {
    seed();
    write(join(home, "config.json"), { defaultProvider: "mine", providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" }, openai: { adapter: "openai", baseUrl: "https://openai.example", apiKey: "old" } } });
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005u" });
    write(join(home, "config.json"), { providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/defaultProvider/);
  });

  test("rejects an invalid value or missing required field on a new provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005s" });
    write(join(home, "config.json"), { providers: { fresh: { adapter: "openai", baseUrl: { future: "https://fresh.example" } } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/baseUrl/);
  });

  test("fails closed for an unrecognized field on a newly added provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005q" });
    write(join(home, "config.json"), { defaultProvider: "fresh", providers: { fresh: { adapter: "openai", baseUrl: "https://fresh.example", futureRoutingMode: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/cannot prove compatible/);
  });

  test("keeps deleted credentials and providers deleted during probation", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005c" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { defaultProvider: "openai", providers: { openai: { adapter: "openai", baseUrl: "https://openai.example" } }, pausedCodexAccountIds: [], userPreference: "edited" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    const current = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(current.providers).toEqual({ openai: { adapter: "openai", baseUrl: "https://openai.example" } });
    expect(current.apiKeys).toBeUndefined();
    expect(current.pausedCodexAccountIds).toEqual([]);
  });

  test("keeps a newly added provider structurally valid while restoring incompatible config", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005j" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { defaultProvider: "fresh", providers: { fresh: { adapter: "openai", baseUrl: "https://example.test", apiKey: "new" } } });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).providers.fresh).toEqual({ adapter: "openai", baseUrl: "https://example.test", apiKey: "new" });
  });

  test("preserves and deletes artificial-analysis API keys during incompatible config restore", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005k" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, codexRoleCapability: { artificialAnalysis: { apiKey: "rotated" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).codexRoleCapability.artificialAnalysis.apiKey).toBe("rotated");
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, codexRoleCapability: {} });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    const retrySnapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005m" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, codexRoleCapability: {} });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: retrySnapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).codexRoleCapability.artificialAnalysis).toBeUndefined();
  });

  test("fails closed when config was absent before update and N creates incompatible credentials", () => {
    seed();
    rmSync(join(home, "config.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005d" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { newShape: true });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(existsSync(join(home, "config.json"))).toBe(true);
  });

  test("fails closed when a pre-contract snapshot cannot safely replace a newer manifest", () => {
    seed();
    rmSync(join(home, "state-manifest.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005h" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { newShape: true });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(existsSync(join(home, "state-manifest.json"))).toBe(true);
  });

  test("rejects malformed authoritative format metadata and permits rebuild stores", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005e" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: "unknown", kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    write(join(home, "state-manifest.json"), manifestWith({ "derived-new": { rollback: "rebuild", note: "no format" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    write(join(home, "state-manifest.json"), manifestWith({ "derived-new": { kind: "derived", note: "no format" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
  });

  test("rejects a snapshot entry with mode bits outside the POSIX permission mask", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005n" });
    const manifestPath = join(snapshot.path, "update-snapshot-manifest.json");
    const markerPath = join(snapshot.path, "update-snapshot-complete.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.entries[0].mode = 0o10000;
    const manifestBytes = Buffer.from(JSON.stringify(manifest) + "\n");
    writeFileSync(manifestPath, manifestBytes);
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    marker.manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    writeFileSync(markerPath, JSON.stringify(marker) + "\n");
    expect(() => readSnapshotManifest(snapshot.path)).toThrow();
  });

  test("refuses a known reader range for an unknown derived store at a newer format", () => {
    seed();
    const readerContract = { ...contract, reads: { ...contract.reads, "derived-new": [1, 1] } };
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract, attemptId: "attempt-0005q" });
    write(join(home, "state-manifest.json"), manifestWith({ "derived-new": { format: 2, minReader: 2, kind: "derived", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
  });

  test("fails closed for a corrupt config before publishing restored stores", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005f" });
    writeFileSync(join(home, "config.json"), "not-json\n");
    write(join(home, "state-manifest.json"), manifestWith({
      config: { format: 2, kind: "authoritative", rollback: "keep" }, "client-link-state": { format: 2, kind: "authoritative", rollback: "restore" },
    }));
    write(join(home, "link/client-link.json"), { linkId: "new" });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(readFileSync(join(home, "config.json"), "utf8")).toContain("not-json");
  });

  test("restore fails closed for a changed snapshot file and keeps the target untouched", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005" });
    const target = join(home, "link/client-link.json");
    write(target, { current: true });
    writeFileSync(join(snapshot.path, "files/opencodex-home/link/client-link.json"), "tampered\n");
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(readFileSync(target, "utf8")).toContain("current");
  });

  test("validates the completion marker attempt and entry count", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005g" });
    const marker = JSON.parse(readFileSync(join(snapshot.path, "update-snapshot-complete.json"), "utf8"));
    marker.attemptId = "attempt-other";
    writeFileSync(join(snapshot.path, "update-snapshot-complete.json"), JSON.stringify(marker) + "\n");
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
  });

  test("refuses a symlinked backups parent", () => {
    if (process.platform === "win32") return;
    seed();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(home, "backups"));
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005l" })).toThrow();
  });

  test("does not include consumed-use records or snapshot internals as source entries", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0006" });
    const sources = (readSnapshotManifest(snapshot.path).entries as any[]).map(entry => entry.source);
    expect(sources.some(source => /spend|reset|auth|accounts/.test(source))).toBe(false);
    expect(sources.some(source => source.includes("update-snapshot"))).toBe(false);
  });

  test("registry has the exact restorable rows from the source table", () => {
    const source = readFileSync(new URL("../../src/state/formats.ts", import.meta.url), "utf8");
    const rows = [...source.matchAll(/restorable\("([^"]+)",\s*"([^"]+)",/g)].map(match => [match[1], match[2]]);
    expect(RESTORABLE_STATE_STORES.map(row => [row.id, row.filename])).toEqual(rows);
  });
});
