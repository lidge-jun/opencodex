import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CODEX_COORDINATOR_SCHEMA_VERSION } from "../../src/codex/transition-state";
import { PENDING_OPERATION_VERSION } from "../../src/integrations/journal";
import { LAB_SQLITE_SCHEMA_VERSION } from "../../src/lab/projection/schema";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { RESPONSE_SPILL_VERSION } from "../../src/responses/spill-store";
import { DELTA_JOURNAL_VERSION } from "../../src/responses/state/delta-journal";
import { HISTORY_SCHEMA_VERSION } from "../../src/routing/history/schema";
import { STATE_STORE_FORMATS, type StateStoreFormat } from "../../src/state/formats";
import {
  readStateManifest, recordStateManifestAtStartup, STATE_MANIFEST_FILENAME, stateManifestPath, writeStateManifest,
} from "../../src/state/manifest";
import { USAGE_FILTER_INDEX_SCHEMA_VERSION } from "../../src/usage/filter-index-contract";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-state-manifest-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const path = (): string => stateManifestPath(home);
const text = (): string => readFileSync(path(), "utf8");
const parsed = (): any => JSON.parse(text());
const withFormat = (id: string, format: number): StateStoreFormat[] =>
  STATE_STORE_FORMATS.map(store => store.id === id ? { ...store, format, minReader: format } : store);

/** Store files with content no manifest code may touch. */
function seedStores(): () => void {
  const files = { "config.json": "{\"version\":2}\n", "auth.json": "{}", "spend-ledger.jsonl": "{\"v\":1}\n", "codex-affinity.sqlite": "not opened" };
  for (const [name, body] of Object.entries(files)) writeFileSync(join(home, name), body);
  const times = Object.keys(files).map(name => statSync(join(home, name)).mtimeMs);
  return () => {
    for (const [name, body] of Object.entries(files)) expect(readFileSync(join(home, name), "utf8")).toBe(body);
    expect(Object.keys(files).map(name => statSync(join(home, name)).mtimeMs)).toEqual(times);
  };
}

describe("state store table", () => {
  test("rows are unique, consistent and name a real owner", () => {
    const ids = STATE_STORE_FORMATS.map(store => store.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(STATE_STORE_FORMATS.map(store => store.root + "/" + store.filename)).size).toBe(ids.length);
    const allowed = { credential: ["never"], authoritative: ["keep", "restore"], derived: ["rebuild", "keep"] };
    for (const store of STATE_STORE_FORMATS) {
      expect(store.minReader, store.id).toBeGreaterThanOrEqual(1);
      expect(store.minReader, store.id).toBeLessThanOrEqual(store.format);
      expect(allowed[store.kind], store.id).toContain(store.rollback);
      expect(existsSync(repoPath(store.ownerModule)), store.ownerModule).toBe(true);
    }
  });

  test("the stores the update plan names have the agreed rows", () => {
    const rowOf = (id: string) => {
      const { filename, format, minReader, kind, rollback } = STATE_STORE_FORMATS.find(store => store.id === id)!;
      return [filename, format, minReader, kind, rollback];
    };
    expect(rowOf("config")).toEqual(["config.json", 2, 2, "authoritative", "keep"]);
    expect(rowOf("auth")).toEqual(["auth.json", 1, 1, "credential", "never"]);
    expect(rowOf("spend-ledger")).toEqual(["spend-ledger.jsonl", 1, 1, "authoritative", "keep"]);
    expect(rowOf("usage-filter-index").slice(3)).toEqual(["derived", "rebuild"]);
    expect(rowOf("link-child-state")).toEqual(["child/state.json", 1, 1, "authoritative", "restore"]);
    expect(rowOf("client-link-state")).toEqual(["link/client-link.json", 1, 1, "authoritative", "restore"]);
  });

  test("formats follow the version constants their owners export", () => {
    const formats = Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, store.format]));
    expect(formats["usage-filter-index"]).toBe(USAGE_FILTER_INDEX_SCHEMA_VERSION);
    expect(formats["routing-history"]).toBe(HISTORY_SCHEMA_VERSION);
    expect(formats["lab-projection"]).toBe(LAB_SQLITE_SCHEMA_VERSION);
    expect(formats["codex-coordinator"]).toBe(CODEX_COORDINATOR_SCHEMA_VERSION);
    expect(formats["responses-state-delta"]).toBe(DELTA_JOURNAL_VERSION);
    expect(formats["responses-state-spill"]).toBe(RESPONSE_SPILL_VERSION);
    for (const id of ["integration-pending", "aside-profile-pending", "hermes-profile-pending"]) {
      expect(formats[id], id).toBe(PENDING_OPERATION_VERSION);
    }
  });
});

describe("state manifest", () => {
  test("a home without one is legacy, and the first write records every store", () => {
    const storesUntouched = seedStores();
    expect(readStateManifest(home)).toEqual({ kind: "missing" });
    expect(writeStateManifest({ version: "1.2.3" })).toEqual({ kind: "written", previous: "missing" });
    const manifest = parsed();
    expect(Object.keys(manifest)).toEqual(["schema", "homeId", "writtenBy", "stores"]);
    expect(manifest.schema).toBe(1);
    expect(manifest.writtenBy).toEqual({ version: "1.2.3", engine: "ts" });
    expect(Object.keys(manifest.stores)).toEqual(STATE_STORE_FORMATS.map(store => store.id));
    expect(manifest.stores.config).toEqual({ format: 2, minReader: 2, kind: "authoritative", rollback: "keep" });
    if (process.platform !== "win32") expect(statSync(path()).mode & 0o777).toBe(0o600);
    storesUntouched();
  });

  test("a rewrite keeps the home id, and an unchanged manifest is not written again", () => {
    writeStateManifest({ version: "1.0.0" });
    const { homeId } = parsed();
    const inode = statSync(path(), { bigint: true }).ino;
    expect(writeStateManifest({ version: "1.0.0" })).toEqual({ kind: "unchanged" });
    expect(statSync(path(), { bigint: true }).ino).toBe(inode);
    expect(writeStateManifest({ version: "1.0.1" })).toEqual({ kind: "written", previous: "ready" });
    expect(parsed().homeId).toBe(homeId);
    expect(parsed().writtenBy.version).toBe("1.0.1");
  });

  test("a crash before the rename leaves the previous manifest and no store change", () => {
    const storesUntouched = seedStores();
    writeStateManifest({ version: "1.0.0" });
    const before = text();
    expect(() => writeStateManifest({ version: "2.0.0", hooks: { beforeRename: () => { throw new Error("crash"); } } })).toThrow("crash");
    expect(text()).toBe(before);
    expect(readdirSync(home).filter(name => name.endsWith(".tmp"))).toEqual([]);
    storesUntouched();
  });

  test("a partial or malformed manifest is rebuilt from the table without touching a store", () => {
    const storesUntouched = seedStores();
    writeStateManifest({ version: "1.0.0" });
    const whole = text();
    const damaged = [
      whole.slice(0, whole.length / 2), "", "null", "[]", "{}",
      JSON.stringify({ ...JSON.parse(whole), homeId: 7 }),
      JSON.stringify({ ...JSON.parse(whole), stores: [] }),
      JSON.stringify({ ...JSON.parse(whole), stores: { config: { format: "2" } } }),
    ];
    for (const body of damaged) {
      writeFileSync(path(), body);
      expect(readStateManifest(home).kind, body.slice(0, 40)).toBe("corrupt");
      expect(writeStateManifest({ version: "1.0.0" })).toEqual({ kind: "written", previous: "corrupt" });
      expect(readStateManifest(home).kind).toBe("ready");
      expect(Object.keys(parsed().stores)).toHaveLength(STATE_STORE_FORMATS.length);
    }
    storesUntouched();
  });

  test("a damaged row costs neither the home id, unknown stores nor the downgrade guard", () => {
    writeStateManifest({ version: "1.0.0" });
    const { homeId } = parsed();
    const damage = (stores: object) => writeFileSync(path(), JSON.stringify({
      ...parsed(), stores: { ...parsed().stores, future: { format: 4 }, auth: "damaged", ...stores },
    }));
    damage({});
    expect(writeStateManifest({ version: "1.0.0" })).toEqual({ kind: "written", previous: "corrupt" });
    expect(parsed().homeId).toBe(homeId);
    expect(parsed().stores.future).toEqual({ format: 4 });
    expect(parsed().stores.auth.format).toBe(1);

    damage({ config: { format: 9 } });
    const before = text();
    expect(writeStateManifest({ version: "1.0.0" })).toEqual({
      kind: "refused", downgrades: [{ id: "config", recorded: 9, requested: 2 }],
    });
    expect(text()).toBe(before);
  });

  test("any other damaged field keeps what is still readable", () => {
    writeStateManifest({ version: "1.0.0" });
    const { homeId } = parsed();
    const damages: Array<[object, boolean]> = [
      [{ writtenBy: undefined }, true], [{ homeId: "?" }, false], [{ schema: undefined }, true], [{ schema: "1" }, true],
    ];
    for (const [damage, keepsHomeId] of damages) {
      const whole = { ...parsed(), homeId, stores: { ...parsed().stores, future: { format: 4 } } };
      writeFileSync(path(), JSON.stringify({ ...whole, ...damage }));
      expect(writeStateManifest({ version: "1.0.0" })).toEqual({ kind: "written", previous: "corrupt" });
      expect(parsed().schema).toBe(1);
      expect(parsed().homeId === homeId).toBe(keepsHomeId);
      expect(parsed().stores.future).toEqual({ format: 4 });

      const newer = JSON.stringify({ ...whole, stores: { ...whole.stores, config: { format: 9 } }, ...damage });
      writeFileSync(path(), newer);
      expect(writeStateManifest({ version: "1.0.0" }).kind).toBe("refused");
      expect(text()).toBe(newer);
      writeFileSync(path(), JSON.stringify(whole));
    }
  });

  test("unknown stores and fields survive every rewrite unchanged", () => {
    writeStateManifest({ version: "1.0.0" });
    const future = { format: 9, minReader: 8, kind: "ledger", rollback: "ask", note: { nested: [1, null] } };
    writeFileSync(path(), JSON.stringify({ ...parsed(), later: true, stores: { "future-store": future, odd: "text", ...parsed().stores } }));
    expect(readStateManifest(home).kind).toBe("ready");
    for (const version of ["1.0.1", "1.0.2"]) {
      expect(writeStateManifest({ version }).kind).toBe("written");
      expect(parsed().stores["future-store"]).toEqual(future);
      expect(parsed().stores.odd).toBe("text");
      expect(parsed().later).toBe(true);
    }
  });

  test("lowering a format is refused with the bytes unchanged unless an export allows it", () => {
    writeStateManifest({ version: "2.0.0", stores: withFormat("config", 3) });
    const before = text();
    expect(writeStateManifest({ version: "1.0.0" })).toEqual({
      kind: "refused", downgrades: [{ id: "config", recorded: 3, requested: 2 }],
    });
    expect(text()).toBe(before);
    expect(writeStateManifest({ version: "1.0.0", allowExportDowngrade: true }).kind).toBe("written");
    expect(parsed().stores.config.format).toBe(2);
    expect(parsed().homeId).toBe(JSON.parse(before).homeId);
  });

  test("a later manifest layout is left alone, also for an export", () => {
    const later = JSON.stringify({ schema: 2, anything: "else" });
    writeFileSync(path(), later);
    expect(writeStateManifest({ version: "1.0.0", allowExportDowngrade: true })).toEqual({ kind: "unsupported", schema: 2 });
    expect(text()).toBe(later);
  });

  test("records rollbackFloor for builds at or above the safety floor and ratchets upward", () => {
    expect(writeStateManifest({ version: "2.100.0" })).toEqual({ kind: "written", previous: "missing" });
    expect(parsed().rollbackFloor).toBe("2.97.0");
    writeFileSync(path(), JSON.stringify({ ...parsed(), rollbackFloor: "2.99.0" }));
    expect(writeStateManifest({ version: "2.100.1" })).toEqual({ kind: "written", previous: "ready" });
    expect(parsed().rollbackFloor).toBe("2.99.0");
  });
});

describe("state manifest at startup", () => {
  test("nothing is written without the spend-ledger owner lock", () => {
    const warnings: string[] = [];
    expect(recordStateManifestAtStartup("1.0.0", message => warnings.push(message))).toBeNull();
    expect(existsSync(path())).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  test("each outcome that needs attention warns, and none throws", () => {
    const warnings: string[] = [];
    const record = () => recordStateManifestAtStartup("1.0.0", message => warnings.push(message));
    const owner = acquireSpendLedgerOwner(home);
    try {
      expect(record()?.kind).toBe("written");
      expect(record()?.kind).toBe("unchanged");
      expect(warnings).toEqual([]);

      writeFileSync(path(), "{\"schema\":1,");
      expect(record()?.kind).toBe("written");
      expect(warnings.pop()).toContain("has been rebuilt");

      writeStateManifest({ version: "2.0.0", stores: withFormat("service-state", 3) });
      expect(record()?.kind).toBe("refused");
      expect(warnings.pop()).toContain("service-state (3, this build writes 2)");

      writeFileSync(path(), "{\"schema\":2}");
      expect(record()?.kind).toBe("unsupported");
      expect(warnings.pop()).toContain("newer OpenCodex");

      rmSync(path());
      mkdirSync(path());
      expect(record()).toBeNull();
      const failure = warnings.pop()!;
      expect(failure).toContain("Could not update " + STATE_MANIFEST_FILENAME);
      expect(failure).not.toContain(basename(home));
      expect(warnings).toEqual([]);
    } finally { owner.release(); }
  });
});
