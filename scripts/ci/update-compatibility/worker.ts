// One fresh process per owner. Only the supervisor reads fixtures or publishes receipts.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StateStoreForwardFormatError, stateStoreFormat } from "../../../src/state/format-guard";
import { fingerprint, type Peers, type Store } from "./peers";

const home = join(process.cwd(), "ocx");
assert.equal(realpathSync(process.env.OPENCODEX_HOME!), realpathSync(home));
const peers: Peers = JSON.parse(await Bun.stdin.text());
const { current, next } = peers;
const [, , row, name] = process.argv;
assert.ok((row === "M10" && name === "config") || row === "M12");
const id = name as Store;
const format = next.formats[id];
const path = join(home, id === "codex-coordinator" ? "coordinator.sqlite" : stateStoreFormat(id).filename);
const digest = (file: string) => Bun.SHA256.hash(readFileSync(file), "hex");
const json = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value) + "\n", { mode: 0o600 });
const protectedFiles: Record<string, string> = { store: path };

let stage = "probe";

async function preserve() {
  const { loadConfig, saveConfig } = await import("../../../src/config");
  const { startServer } = await import("../../../src/server");
  const { directLocalHttpFetch } = await import("../../../src/server/direct-local-http");
  const { providers } = current.config;
  const original = providers["fixture-chat"];
  const retry = { ...original.transientRetryOn5xx, ...next.unknown };
  json(path, { ...current.config, xFutureTopLevel: peers.xFutureTopLevel, ...next.unknown,
    privacy: { maskEmails: true, ...next.unknown },
    providers: {
      "fixture-chat": { ...original, ...next.unknown, transientRetryOn5xx: retry },
      removable: { ...providers.removable, ...next.unknown },
    },
  });
  const before = fingerprint(protectedFiles);
  function checkDisk(attempts: number, deleted: boolean) {
    stage = "unknown-fields";
    const disk = JSON.parse(readFileSync(path, "utf8"));
    const kept = disk.providers["fixture-chat"];
    assert.deepEqual(disk.xFutureTopLevel, peers.xFutureTopLevel);
    for (const block of [disk, disk.privacy, kept, kept?.transientRetryOn5xx]) {
      assert.deepEqual(block?.futureField, next.unknown.futureField);
    }
    stage = "mutation";
    assert.equal(disk.openaiProviderTierVersion, current.formats.config);
    assert.equal(kept.transientRetryOn5xx.attempts, attempts);
    assert.equal(Object.hasOwn(disk.providers, "removable"), !deleted);
    if (!deleted) assert.deepEqual(disk.providers.removable.futureField, next.unknown.futureField);
  }
  stage = "startup";
  const server = startServer(0);
  try {
    const response = await directLocalHttpFetch("http://127.0.0.1:" + server.port + "/healthz");
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(loadConfig().defaultProvider, current.config.defaultProvider);
  } finally { await server.stop(true); }
  checkDisk(2, false);
  const config = loadConfig();
  assert.equal(config.providers["fixture-chat"]?.transientRetryOn5xx?.attempts, 2);
  config.providers["fixture-chat"]!.transientRetryOn5xx = { enabled: true, attempts: 1 };
  delete config.providers.removable;
  saveConfig(config);
  checkDisk(1, true);
  const again = loadConfig();
  assert.equal(again.providers["fixture-chat"]?.transientRetryOn5xx?.attempts, 1);
  assert.equal(again.providers.removable, undefined);
  again.connectTimeoutMs = 4321;
  saveConfig(again);
  checkDisk(1, true);
  assert.equal(loadConfig().connectTimeoutMs, 4321);
  return before;
}

async function seed() {
  if (id === "config") {
    json(path, { ...current.config, openaiProviderTierVersion: format, ...next.unknown });
  } else if (path.endsWith(".sqlite")) {
    const db = new Database(path);
    try {
      db.exec("CREATE TABLE futureField(value TEXT)");
      db.run("INSERT INTO futureField VALUES (?)", [JSON.stringify(next.unknown.futureField)]);
      if (id === "api-key-budgets") {
        db.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        db.run("INSERT INTO meta VALUES ('schema_version', ?)", [String(format)]);
      } else db.exec(`PRAGMA user_version = ${format}`);
    } finally { db.close(); }
    for (const suffix of ["-journal", "-wal", "-shm"]) protectedFiles[suffix] = path + suffix;
  } else if (id === "responses-state" || id === "responses-state-delta") {
    const { responseSpillDirectory, writeResponseSpillDurably } = await import("../../../src/responses/spill-store");
    const ref = writeResponseSpillDurably("resp_peer", { createdAt: Date.now(), items: [{ role: "user", content: "keep" }] });
    protectedFiles.spill = join(responseSpillDirectory(), ref.fileName);
    const snapshot = join(home, stateStoreFormat("responses-state").filename);
    if (id === "responses-state") {
      json(path, { version: format, states: [], ...next.unknown });
      protectedFiles.delta = path + ".delta.jsonl";
    } else {
      protectedFiles.snapshot = snapshot;
      json(snapshot, { version: current.formats["responses-state"], states: [] });
      json(path, { v: format, op: "base", digest: digest(snapshot), bytes: readFileSync(snapshot).length, ...next.unknown });
    }
  } else {
    const body = id === "api-key-cooldowns" ? { rows: [], epochs: {}, allEpoch: 0 } : { entries: [] };
    json(path, { version: format, ...body, ...next.unknown });
  }
}

function refused(error: unknown) {
  assert.ok(error instanceof StateStoreForwardFormatError);
  assert.equal(error.storeId, id);
  assert.equal(error.found, format);
  assert.equal(error.supported, current.formats[id]);
  return true;
}

async function exerciseOwner() {
  switch (id) {
    case "config": {
      const { ConfigNewerVersionError, loadConfig, saveConfig, getDefaultConfig } = await import("../../../src/config");
      const { startServer, waitForFailedStartRollback } = await import("../../../src/server");
      const newer = (error: unknown) => {
        assert.ok(error instanceof ConfigNewerVersionError);
        assert.deepEqual(error.newer, { field: "openaiProviderTierVersion", found: format, supported: current.formats.config });
        return true;
      };
      assert.throws(() => loadConfig(), newer);
      assert.throws(() => saveConfig(getDefaultConfig()), newer);
      try {
        await startServer(0).stop(true);
      } catch (error) {
        newer(error);
        await waitForFailedStartRollback(error);
        return;
      }
      throw Error("started with newer config");
    }
    case "codex-reset-credit-journal": {
      const { createResetCreditAutoRedeemer } = await import("../../../src/codex/reset-credit-auto-redeem");
      const now = Date.parse("2026-12-01T10:00:00Z");
      let spent = false;
      const redeemer = createResetCreditAutoRedeemer({
        accountId: "fixture", settings: () => ({ enabled: true, leadTimeMinutes: 10 }), now: () => now,
        inspect: async () => ({ credits: [{ granted_at: "2026-11-01T00:00:00Z",
          expires_at: new Date(now + 300_000).toISOString(), id: "RateLimitResetCredit_fixture" }] }),
        consume: async () => { spent = true; return { code: "reset" }; },
      });
      try {
        const result = await redeemer.tick();
        assert.ok(result.kind === "error");
        refused(result.cause);
        assert.equal(spent, false);
      } finally { redeemer.stop(); }
      return;
    }
    case "api-key-budgets": {
      const { ApiKeyBudgetStore } = await import("../../../src/server/api-key-budgets/store");
      for (const create of [false, true]) assert.throws(() => ApiKeyBudgetStore.open(home, path, { create })?.close(), refused);
      return;
    }
    case "thought-signature-replay": {
      const replay = await import("../../../src/responses/thought-signature-replay");
      const scope = { clientThreadId: "fixture", current: {
        providerName: "google", adapterName: "google", modelId: "fixture", credentialIdentity: "fixture",
        credentialDurableIdentity: "fixture", providerDestinationIdentity: "local", providerDestinationDurableIdentity: "local",
      } };
      assert.equal(replay.lookupReplayThoughtSignature("call", scope), undefined);
      refused(replay.thoughtSignatureReplayRefusalForTests());
      await replay.rememberThoughtSignatureForReplay("call", "synthetic", scope).durable;
      assert.equal(replay.lookupReplayThoughtSignature("call", scope), "synthetic");
      return;
    }
    case "responses-state":
    case "responses-state-delta": {
      const state = await import("../../../src/responses/state");
      const { responseStateFormatRefusal } = await import("../../../src/responses/state/persistence-mode");
      state.configureResponseStatePersistence("disk");
      state.rememberResponseState({ model: "fixture/model", input: "hello", store: false },
        { id: "resp_new", output: [], status: "completed" }, undefined, { force: true });
      refused(responseStateFormatRefusal());
      assert.equal(state.responseStatePersistenceMode(), "memory-only");
      state.sweepOrphanedResponseSpills();
      await state.flushResponseState();
      return;
    }
    case "api-key-cooldowns": {
      const { ApiKeyCooldownStore } = await import("../../../src/providers/api-key-cooldown-store");
      const store = new ApiKeyCooldownStore(home);
      assert.throws(() => store.load(), refused);
      store.record({ provider: "fixture", keyId: "one", generation: "g", cooldownUntil: Date.now() + 60_000 });
      assert.equal(store.flush(), false);
      refused(store.formatRefusal);
      return;
    }
    case "codex-coordinator": {
      const { openCodexCoordinatorTransaction } = await import("../../../src/codex/transition-state");
      assert.throws(() => openCodexCoordinatorTransaction(path, { direction: "apply" }), refused);
      return;
    }
    case "codex-affinity": {
      const { acquireSpendLedgerOwner } = await import("../../../src/lib/spend-ledger-owner");
      const affinity = await import("../../../src/codex/routing/thread-affinity-store");
      const { codexConversationKeyFor } = await import("../../../src/codex/lineage");
      const lease = acquireSpendLedgerOwner();
      try {
        assert.deepEqual(affinity.adoptStoredThreadRows(codexConversationKeyFor("fixture", "thread"), Date.now()), []);
        refused(affinity.codexAffinityFormatRefusalForTests());
        affinity.recordAllCleared();
        affinity.flushCodexAffinityStoreForTests();
      } finally { lease.release(); }
      return;
    }
    default: throw Error("missing owner");
  }
}

async function refusal() {
  await seed();
  const before = fingerprint(protectedFiles);
  stage = "refusal";
  await exerciseOwner();
  return before;
}

try {
  const before = row === "M10" ? await preserve() : await refusal();
  json("result.json", { status: "pass", before, files: protectedFiles });
} catch (error) {
  json("result.json", { status: "fail", reason: error instanceof assert.AssertionError ? stage : "probe" });
}
