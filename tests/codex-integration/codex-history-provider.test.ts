import { samePath } from "../helpers/same-path";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { classifyRecoverableHistoryError, countPendingOpencodexHistory, historyBackupPathFor, isRecoverableHistoryError, legacyHistoryBackupPathFor, migrateHistoryToOpenai, resolveExistingHistoryBackupPath, restoreLegacyOpenaiHistory, restoredUserEventFor, setAfterNoopPendingCountForTests, setAfterStrictHistoryRolloutAppendForTests, setBeforeHistoryApplyTransactionForTests, setBeforeHistoryBackupConsumeForTests, setBeforeStrictHistoryRolloutAppendForTests, setHistoryDbBusyTimeoutForTests, snapshotCodexHistoryNoop, syncCodexHistoryProvider, withHistoryRetry } from "../../src/codex/history-provider";
import { codexHistoryBackupId, legacyCodexHistoryBackupId, sameCodexHistoryPath } from "../../src/codex/history-manifest";
import { INVALID_HISTORY_BACKUP_FIXTURES, validHistoryBackupFixture } from "../helpers/codex-history-manifest-fixtures";
import { preflightCodexHistoryInjection, setHistoryAppendHooksForTests } from "../../src/codex/history-provider";
import { setStateDbPreflightOpenFailureForTests } from "../../src/codex/history-state-open";

// Windows CI: a transient file lock can consume the full production 5s busy timeout, tripping
// bun's 5s default per-test timeout by itself. Fail fast into withHistoryRetry instead.
setHistoryDbBusyTimeoutForTests(250);
// Windows CI runners also have slow filesystems: legitimate sqlite open/fsync cycles in this
// file measure 5-7s there (vs <100ms locally), straddling bun's 5s default. Explicit headroom.
setDefaultTimeout(30_000);

const noopSnapshotArtifacts = new Set<string>();
afterEach(() => {
  setHistoryAppendHooksForTests(undefined);
  setStateDbPreflightOpenFailureForTests(undefined);
  setBeforeHistoryBackupConsumeForTests(undefined);
  setBeforeStrictHistoryRolloutAppendForTests(undefined);
  setAfterStrictHistoryRolloutAppendForTests(undefined);
  setBeforeHistoryApplyTransactionForTests(undefined);
  for (const path of noopSnapshotArtifacts) rmSync(path, { recursive: true, force: true });
  noopSnapshotArtifacts.clear();
});

/** Read the LAST session_meta payload, mirroring the app's last-writer-wins fold over rollout lines. */
function latestSessionMetaPayload(path: string): Record<string, unknown> {
  const lines = readFileSync(path, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes("\"session_meta\"")) continue;
    const rec = JSON.parse(line);
    if (rec?.type === "session_meta" && rec.payload) return rec.payload;
  }
  throw new Error(`no session_meta line in ${path}`);
}

function makeFixture({ includeExec = false, includeLegacy = false } = {}) {
  const dir = join(tmpdir(), `ocx-history-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const rollout = join(dir, "rollout.jsonl");
  writeFileSync(rollout, [
    JSON.stringify({
      type: "session_meta",
      payload: { id: "thread-1", model_provider: "openai", cwd: dir },
    }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "x" } }),
  ].join("\n") + "\n");
  const execRollout = join(dir, "exec-rollout.jsonl");
  writeFileSync(execRollout, [
    JSON.stringify({
      type: "session_meta",
      payload: { id: "thread-2", model_provider: "opencodex", source: "exec", cwd: dir },
    }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "y" } }),
  ].join("\n") + "\n");
  const legacyRollout = join(dir, "legacy-rollout.jsonl");
  writeFileSync(legacyRollout, [
    JSON.stringify({
      type: "session_meta",
      payload: { id: "thread-3", model_provider: "opencodex", source: "cli", cwd: dir },
    }),
    JSON.stringify({ type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "z" } }),
  ].join("\n") + "\n");
  const mtime = new Date("2026-01-02T03:04:05.000Z");
  utimesSync(rollout, mtime, mtime);
  utimesSync(execRollout, mtime, mtime);
  utimesSync(legacyRollout, mtime, mtime);

  const dbPath = join(dir, "state_5.sqlite");
  const backupPath = join(dir, "codex-history-backup.json");
  const db = new Database(dbPath);
  db.run(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      source TEXT NOT NULL,
      first_user_message TEXT,
      has_user_event INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.run(`
    INSERT INTO threads (id, rollout_path, model_provider, source, first_user_message, has_user_event)
    VALUES ('thread-1', ?, 'openai', 'vscode', 'hello', 0)
  `, rollout);
  if (includeExec) {
    db.run(`
      INSERT INTO threads (id, rollout_path, model_provider, source, first_user_message, has_user_event)
      VALUES ('thread-2', ?, 'opencodex', 'exec', 'hello from exec', 0)
    `, execRollout);
  }
  if (includeLegacy) {
    db.run(`
      INSERT INTO threads (id, rollout_path, model_provider, source, first_user_message, has_user_event)
      VALUES ('thread-3', ?, 'opencodex', 'cli', 'legacy remapped row', 1)
    `, legacyRollout);
  }
  db.close();
  return { dbPath, backupPath, rollout, execRollout, legacyRollout, mtime };
}

describe("Codex history provider sync", () => {
  test("descriptor guard rejects adjacent NTFS-sized file identities", () => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const id = 9_007_199_254_740_992n;
    const realLstat = fs.lstatSync, realFstat = fs.fstatSync, realOpen = fs.openSync, realClose = fs.closeSync;
    let armed = false;
    const rolloutFds = new Set<number>();
    const open = spyOn(fs, "openSync").mockImplementation(((path, flags, mode) => {
      const fd = realOpen(path, flags, mode);
      if (samePath(path, fixture.rollout)) rolloutFds.add(fd);
      return fd;
    }) as typeof fs.openSync);
    const close = spyOn(fs, "closeSync").mockImplementation((fd => { rolloutFds.delete(fd); realClose(fd); }) as typeof fs.closeSync);
    const lstat = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
      const stat = options?.bigint ? realLstat(path, { bigint: true }) : realLstat(path);
      return samePath(path, fixture.rollout) && armed ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
        { ino: options?.bigint ? id : Number(id) }) : stat;
    }) as typeof fs.lstatSync);
    const fstat = spyOn(fs, "fstatSync").mockImplementation(((fd, options) => {
      const stat = options?.bigint ? realFstat(fd, { bigint: true }) : realFstat(fd);
      return armed && rolloutFds.has(fd) ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
        { ino: options?.bigint ? id + 1n : Number(id + 1n) }) : stat;
    }) as typeof fs.fstatSync);
    setHistoryAppendHooksForTests({ beforeWrite: () => { armed = true; } });
    try {
      expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
        .toMatchObject({ failed: true, integrityCode: "history_rollout_identity_changed" });
    } finally { close.mockRestore(); open.mockRestore(); fstat.mockRestore(); lstat.mockRestore(); }
  });
  test.each(["{broken", "null", "[]", "42", '"text"'])("invalid first record %s is a structured integrity failure", (first) => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath,".."));
    writeFileSync(fixture.rollout, first + "\n");
    expect(syncCodexHistoryProvider("opencodex",fixture.dbPath,fixture.backupPath)).toMatchObject({failed:true,rows:0,files:0,integrityCode:"history_rollout_record_invalid"});
    const db = new Database(fixture.dbPath);
    db.run("UPDATE threads SET model_provider='opencodex'");
    db.close();
    expect(restoreLegacyOpenaiHistory(fixture.dbPath)).toMatchObject({failed:true,rows:0,files:0,integrityCode:"history_rollout_record_invalid"});
    expect(readFileSync(fixture.rollout,"utf8")).toBe(first+"\n");
  });

  test.each(["beforeWrite", "afterWrite"] as const)("descriptor-bound append refuses path replacement %s", (stage) => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath,".."));
    const replacement=JSON.stringify({ordinal:0,type:"session_meta",payload:{id:"thread-1",history_mode:"paginated",model_provider:"openai"}})+"\n";
    setHistoryAppendHooksForTests({[stage]:(path:string)=>{
      if(path!==fixture.rollout)return;
      renameSync(path,path+".old");
      writeFileSync(path,replacement);
    }});
    expect(syncCodexHistoryProvider("opencodex",fixture.dbPath,fixture.backupPath)).toMatchObject({failed:true,rows:0,integrityCode:"history_rollout_identity_changed"});
    expect(readFileSync(fixture.rollout,"utf8")).toBe(replacement);
    const db=new Database(fixture.dbPath,{readonly:true});
    expect(db.query("SELECT model_provider FROM threads WHERE id='thread-1'").get()).toEqual({model_provider:"openai"});
    db.close();
  });

  for (const stage of ["beforeFirstLineOpen", "beforeFirstLineWrite", "afterFirstLineWrite"] as const) {
    test.each([false, true])(`first-line identity guard preserves replacement (${stage}, strict=%s)`, (strict) => {
      const fixture = makeFixture();
      noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
      // Leave enough first-line padding for forward provider replacement in place.
      const raw = readFileSync(fixture.rollout, "utf8");
      writeFileSync(fixture.rollout, raw.replace('"model_provider":"openai"', '"model_provider":"openai"                '));
      if (strict) expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath).rows).toBe(1);
      const provider = strict ? "opencodex" : "openai";
      const replacement = JSON.stringify({ordinal:0,type:"session_meta",payload:{id:"thread-1",history_mode:"paginated",model_provider:provider}}) + "\n";
      let fired = false;
      setHistoryAppendHooksForTests({[stage]:(path:string)=>{
        if(path!==fixture.rollout || fired)return;
        fired=true;
        renameSync(path,path+".old");
        writeFileSync(path,replacement);
      }});
      const result=syncCodexHistoryProvider(strict?"openai":"opencodex",fixture.dbPath,fixture.backupPath);
      expect(fired).toBe(true);
      expect(result).toMatchObject({failed:true,rows:0,integrityCode:strict?"history_backup_partial_restore":"history_rollout_identity_changed"});
      expect(readFileSync(fixture.rollout,"utf8")).toBe(replacement);
      const db=new Database(fixture.dbPath,{readonly:true});
      expect(db.query("SELECT model_provider FROM threads WHERE id='thread-1'").get()).toEqual({model_provider:provider});
      db.close();
      if(strict) expect(existsSync(fixture.backupPath)).toBe(true);
    });
  }

  test("late paginated conversion rolls back routing instead of swallowing integrity failure",()=>{
    const fixture=makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath,".."));
    const replacement=JSON.stringify({ordinal:0,type:"session_meta",payload:{id:"thread-1",history_mode:"paginated",model_provider:"openai"}})+"\n";
    setBeforeHistoryApplyTransactionForTests(()=>writeFileSync(fixture.rollout,replacement));
    expect(syncCodexHistoryProvider("opencodex",fixture.dbPath,fixture.backupPath)).toMatchObject({failed:true,rows:0,integrityCode:"history_paginated_requires_native_writer"});
    expect(readFileSync(fixture.rollout,"utf8")).toBe(replacement);
    const db=new Database(fixture.dbPath,{readonly:true});
    expect(db.query("SELECT model_provider FROM threads WHERE id='thread-1'").get()).toEqual({model_provider:"openai"});
    db.close();
  });
  test("refuses legacy rows in a migration-capable store before external writes", () => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const before = readFileSync(fixture.rollout, "utf8");
    const db = new Database(fixture.dbPath);
    db.run("ALTER TABLE threads ADD COLUMN history_mode TEXT DEFAULT 'legacy'");
    db.close();
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath)).toMatchObject({failed:true,rows:0,files:0,integrityCode:"history_paginated_requires_native_writer"});
    expect(readFileSync(fixture.rollout,"utf8")).toBe(before);
    expect(existsSync(fixture.backupPath)).toBe(false);
  });
  test("injection preflight reports the paginated refusal for every target set that reaches a paginated row", () => {
    const fixture = makeFixture({ includeLegacy: true });
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const db = new Database(fixture.dbPath);
    db.run("ALTER TABLE threads ADD COLUMN history_mode TEXT DEFAULT 'legacy'");
    db.run("UPDATE threads SET history_mode='paginated' WHERE id='thread-3'");
    db.close();
    expect(preflightCodexHistoryInjection(false, false, fixture.dbPath)).toBe("history_paginated_requires_native_writer");
    expect(preflightCodexHistoryInjection(true, true, fixture.dbPath)).toBe("history_paginated_requires_native_writer");
    expect(preflightCodexHistoryInjection(true, false, fixture.dbPath)).toBeNull();
    expect(existsSync(fixture.backupPath)).toBe(false);
  });
  test("injection preflight refuses a paginated openai row that scans after a paginated opencodex row", () => {
    const fixture = makeFixture({ includeLegacy: true });
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const db = new Database(fixture.dbPath);
    db.run("ALTER TABLE threads ADD COLUMN history_mode TEXT DEFAULT 'legacy'");
    // The provider-table target set has no ORDER BY: the paginated opencodex row scans
    // first and must not stand the check down before the paginated openai row is seen.
    db.run("UPDATE threads SET model_provider='opencodex', history_mode='paginated' WHERE id='thread-1'");
    db.run("UPDATE threads SET model_provider='openai', history_mode='paginated' WHERE id='thread-3'");
    db.close();
    expect(preflightCodexHistoryInjection(true, true, fixture.dbPath)).toBe("history_paginated_openai_requires_native_writer");
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test.each(["compressed sibling", "large ordinal", "large ordinal before legacy metadata", "beyond inspection cap", "blank tail window"])("preflight and apply preserve history with %s", kind => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const first = readFileSync(fixture.rollout, "utf8").split("\n")[0]!;
    const compressed = kind === "compressed sibling";
    const large = kind === "beyond inspection cap" ? (1 << 24) : (1 << 20);
    const last = { ordinal: 1, type: "event_msg", payload: { message: "x".repeat(compressed ? 1 : large) } };
    let trailer = "";
    if (kind === "large ordinal before legacy metadata") trailer = first + "\n";
    if (kind === "blank tail window") trailer = "\n".repeat(1 << 20);
    const data = Buffer.from(first + "\n" + JSON.stringify(last) + "\n" + trailer);
    const path = compressed ? fixture.rollout + ".zst" : fixture.rollout;
    const original = compressed ? zstdCompressSync(data) : data;
    if (compressed) rmSync(fixture.rollout);
    writeFileSync(path, original);
    const code = kind.startsWith("large ordinal") ? "history_paginated_requires_native_writer" : "history_rollout_uninspectable";
    expect(preflightCodexHistoryInjection(true, true, fixture.dbPath)).toBe(code);
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: code });
    expect(readFileSync(path).equals(original)).toBe(true);
    if (compressed) expect(existsSync(fixture.rollout)).toBe(false);
    expect(existsSync(fixture.backupPath)).toBe(false);
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      expect(db.query("SELECT model_provider FROM threads WHERE id='thread-1'").get()).toEqual({ model_provider: "openai" });
    } finally { db.close(); }
  });

  test.each([true, false])("direct compressed path during explicit legacy recovery (exists=%s)", present => {
    const fixture = makeFixture({ includeLegacy: true });
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const path = fixture.legacyRollout + ".zst";
    const original = zstdCompressSync(readFileSync(fixture.legacyRollout));
    if (present) writeFileSync(path, original);
    rmSync(fixture.legacyRollout);
    const db = new Database(fixture.dbPath);
    try {
      db.run("UPDATE threads SET rollout_path=? WHERE id='thread-3'", [path]);
      const result = restoreLegacyOpenaiHistory(fixture.dbPath);
      if (present) {
        expect(result).toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: "history_rollout_uninspectable" });
        expect(readFileSync(path).equals(original)).toBe(true);
      } else {
        expect(result).toMatchObject({ rows: 1, files: 0 });
        expect(existsSync(path)).toBe(false);
      }
      expect(db.query("SELECT model_provider FROM threads WHERE id='thread-3'").get())
        .toEqual({ model_provider: present ? "opencodex" : "openai" });
    } finally { db.close(); }
  });

  test("an unterminated legacy record cannot be joined to a metadata append", () => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const original = readFileSync(fixture.rollout, "utf8").trimEnd();
    writeFileSync(fixture.rollout, original);
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: "history_rollout_uninspectable" });
    expect(readFileSync(fixture.rollout, "utf8")).toBe(original);
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test("compression between the file check and lstat rolls back the provider change", () => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const compressed = zstdCompressSync(readFileSync(fixture.rollout));
    let armed = false;
    let converted = false;
    setBeforeHistoryApplyTransactionForTests(() => { armed = true; });
    const originalLstat = fs.lstatSync;
    const stat = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
      if (armed && !converted && path === fixture.rollout) {
        writeFileSync(fixture.rollout + ".zst", compressed);
        rmSync(fixture.rollout);
        converted = true;
      }
      return originalLstat(path, options);
    }) as typeof fs.lstatSync);
    try {
      expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
        .toMatchObject({ failed: true, rows: 0, files: 0, integrityCode: "history_rollout_uninspectable" });
    } finally { stat.mockRestore(); }
    expect(converted).toBe(true);
    expect(readFileSync(fixture.rollout + ".zst").equals(compressed)).toBe(true);
    expect(JSON.parse(readFileSync(fixture.backupPath, "utf8")).entries["thread-1"].relabel).toBe("pending");
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      expect(db.query("SELECT model_provider FROM threads WHERE id='thread-1'").get()).toEqual({ model_provider: "openai" });
    } finally { db.close(); }
  });

  test.each(["metadata", "event"])("large unnumbered legacy %s remains routable", kind => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const meta = JSON.parse(readFileSync(fixture.rollout, "utf8").split("\n")[0]!);
    const large = "한".repeat(360_000);
    const records = [meta];
    if (kind === "metadata") meta.payload.base_instructions = { text: large };
    else records.push({ type: "event_msg", payload: { message: large } });
    writeFileSync(fixture.rollout, records.map(record => JSON.stringify(record)).join("\r\n") + "\r\n");
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath)).toMatchObject({ rows: 1, files: 1 });
    expect(latestSessionMetaPayload(fixture.rollout).model_provider).toBe("opencodex");
  });

  for (const marker of ["ordinal", "history_mode"] as const) {
    test(`refuses paginated ${marker} before routing any row or writing a manifest`, () => {
      const fixture = makeFixture();
      noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
      const records = readFileSync(fixture.rollout, "utf8").trim().split("\n").map(line => JSON.parse(line));
      if (marker === "ordinal") records.forEach((record, ordinal) => { record.ordinal = ordinal; });
      else records[0].payload.history_mode = "paginated";
      const before = records.map(record => JSON.stringify(record)).join("\n") + "\n";
      writeFileSync(fixture.rollout, before);
      const result = syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
      expect(result).toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: "history_paginated_requires_native_writer" });
      expect(readFileSync(fixture.rollout, "utf8")).toBe(before);
      expect(existsSync(fixture.backupPath)).toBe(false);
      const db = new Database(fixture.dbPath, { readonly: true });
      expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "openai" });
      db.close();
    });
  }

  for (const marker of ["ordinal", "history_mode"] as const) {
    test(`refuses a later paginated ${marker} when the first line is still legacy`, () => {
      const fixture = makeFixture();
      noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
      const records = readFileSync(fixture.rollout, "utf8").trim().split("\n").map(line => JSON.parse(line));
      const first = records[0];
      // Keep line 1 legacy. A later native migration writes the paginated marker
      // onto a new session_meta (and, for ordinals, the following event) so the
      // first-line-only guard would miss it and clone ordinal 0 (#4311).
      const laterMeta = marker === "ordinal"
        ? { ordinal: 0, type: "session_meta", payload: { ...first.payload } }
        : { type: "session_meta", payload: { ...first.payload, history_mode: "paginated" } };
      const laterEvent = marker === "ordinal"
        ? { ordinal: 1, type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "x" } }
        : { type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "x" } };
      const before = [first, laterMeta, laterEvent].map(record => JSON.stringify(record)).join("\n") + "\n";
      writeFileSync(fixture.rollout, before);
      const result = syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
      expect(result).toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: "history_paginated_requires_native_writer" });
      expect(readFileSync(fixture.rollout, "utf8")).toBe(before);
      expect(existsSync(fixture.backupPath)).toBe(false);
      const db = new Database(fixture.dbPath, { readonly: true });
      expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "openai" });
      db.close();
    });
  }

  test("preserves a routed paginated rollout and its restore manifest", () => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath).failed).toBeUndefined();
    const records = readFileSync(fixture.rollout, "utf8").trim().split("\n").map(line => JSON.parse(line));
    records.forEach((record, ordinal) => { record.ordinal = ordinal; });
    const before = records.map(record => JSON.stringify(record)).join("\n") + "\n";
    writeFileSync(fixture.rollout, before);
    const manifest = readFileSync(fixture.backupPath, "utf8");
    for (const result of [syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath), restoreLegacyOpenaiHistory(fixture.dbPath)]) {
      expect(result).toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: "history_paginated_requires_native_writer" });
    }
    expect(readFileSync(fixture.rollout, "utf8")).toBe(before);
    expect(readFileSync(fixture.backupPath, "utf8")).toBe(manifest);
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "opencodex" });
    db.close();
  });

  test("preserves a routed rollout that later becomes paginated past line 1", () => {
    const fixture = makeFixture();
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath).failed).toBeUndefined();
    const records = readFileSync(fixture.rollout, "utf8").trim().split("\n").map(line => JSON.parse(line));
    // First line stays legacy. Native conversion appends paginated records after
    // routing, which is the #4311 projector-stop shape if we cloned ordinal 0.
    records.push({ ordinal: 0, type: "session_meta", payload: { id: "thread-1", model_provider: "opencodex", history_mode: "paginated" } });
    records.push({ ordinal: 1, type: "event_msg", timestamp: "2026-01-01T00:00:01.000Z", payload: { message: "x" } });
    const before = records.map(record => JSON.stringify(record)).join("\n") + "\n";
    writeFileSync(fixture.rollout, before);
    const manifest = readFileSync(fixture.backupPath, "utf8");
    for (const result of [syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath), restoreLegacyOpenaiHistory(fixture.dbPath)]) {
      expect(result).toMatchObject({ rows: 0, files: 0, failed: true, integrityCode: "history_paginated_requires_native_writer" });
    }
    expect(readFileSync(fixture.rollout, "utf8")).toBe(before);
    expect(readFileSync(fixture.backupPath, "utf8")).toBe(manifest);
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "opencodex" });
    db.close();
  });

  test("maps resumable Codex threads to opencodex via the latest session_meta", () => {
    const { dbPath, backupPath, rollout } = makeFixture();

    const result = syncCodexHistoryProvider("opencodex", dbPath, backupPath);

    expect(result).toEqual({ rows: 1, files: 1 });
    const db = new Database(dbPath);
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "opencodex" });
    expect(db.query("SELECT has_user_event FROM threads WHERE id = 'thread-1'").get()).toEqual({ has_user_event: 1 });
    db.close();
    expect(latestSessionMetaPayload(rollout).model_provider).toBe("opencodex");
  });

  test("routes and exactly restores a resumable row with a null first-user message", () => {
    const fixture = makeFixture();
    const db = new Database(fixture.dbPath);
    db.run("UPDATE threads SET first_user_message = NULL, has_user_event = 0 WHERE id = 'thread-1'");
    db.close();

    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const routed = new Database(fixture.dbPath, { readonly: true });
    expect(routed.query("SELECT model_provider, first_user_message, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "opencodex", first_user_message: null, has_user_event: 0 });
    routed.close();

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const restored = new Database(fixture.dbPath, { readonly: true });
    expect(restored.query("SELECT model_provider, source, first_user_message, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", source: "vscode", first_user_message: null, has_user_event: 0 });
    restored.close();
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test("a surviving manifest is re-snapshotted by the next routing attempt (#3026)", () => {
    // A manifest that outlives its restore is the real hazard: its recorded snapshot
    // describes the PREVIOUS attempt. Carrying it into a new route makes the new routed row
    // match the expected post-image, and restore then erases activity that arrived in
    // between. Forcing the consume to fail is what actually reaches that path - an ordinary
    // restore deletes the manifest and the reopen code never runs.
    const fixture = makeFixture();
    const db = new Database(fixture.dbPath);
    db.run("UPDATE threads SET first_user_message = NULL, has_user_event = 0 WHERE id = 'thread-1'");
    db.close();

    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });

    setBeforeHistoryBackupConsumeForTests(() => {
      throw new Error("manifest consume interrupted");
    });
    try {
      // Reported rather than thrown: the restore itself succeeded, only the consume failed.
      expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
        .toMatchObject({ failed: true });
    } finally {
      setBeforeHistoryBackupConsumeForTests(undefined);
    }
    expect(existsSync(fixture.backupPath)).toBe(true);
    // The restore landed and only finalization failed, so the surviving manifest records
    // that its relabel is undone - the proof a later attempt needs to refresh its baseline.
    expect(JSON.parse(readFileSync(fixture.backupPath, "utf8")).entries["thread-1"].relabel).toBe("none");

    // The user types while the manifest is still on disk, then a second route runs.
    const active = new Database(fixture.dbPath);
    active.run("UPDATE threads SET first_user_message = 'hello', has_user_event = 1 WHERE id = 'thread-1'");
    active.close();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);

    const after = JSON.parse(readFileSync(fixture.backupPath, "utf8")) as {
      version: number;
      entries: Record<string, { relabel?: string; hadFirstUserMessage?: boolean }>;
    };
    expect(after.version).toBe(2);
    // Re-snapshotted for THIS attempt: the message is non-empty now, so the expected
    // post-image is a 1 that OpenCodex itself wrote.
    expect(after.entries["thread-1"]?.hadFirstUserMessage).toBe(true);

    // And the user's activity survives the restore rather than being read as OpenCodex's.
    syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath);
    const restored = new Database(fixture.dbPath, { readonly: true });
    expect(restored.query("SELECT model_provider, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", has_user_event: 1 });
    restored.close();
  });

  test("refuses to reroute when the surviving manifest cannot prove its relabel was undone", () => {
    // If the "none" proof could not be written - a read-only directory during the rewrite,
    // say - the entry still reads "committed" while the row has drifted. Keeping the
    // recorded baseline would erase the user's event; refreshing it would preserve one
    // OpenCodex authored. Undecidable, so refuse rather than pick.
    //
    // Undecidable requires that the previous route COULD have written the differing event:
    // it sets 1 only when the message was non-empty at its own snapshot. So this fixture
    // keeps the message, unlike the expected-0 case where an observed 1 is provably the
    // user's.
    const fixture = makeFixture();

    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });

    // Restore lands, finalization fails, and the proof write fails too: hand-write the
    // manifest back to "committed" to model that outcome exactly.
    setBeforeHistoryBackupConsumeForTests(() => { throw new Error("manifest consume interrupted"); });
    try {
      expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
        .toMatchObject({ failed: true });
    } finally {
      setBeforeHistoryBackupConsumeForTests(undefined);
    }
    const stranded = JSON.parse(readFileSync(fixture.backupPath, "utf8")) as {
      entries: Record<string, { relabel?: string }>;
    };
    stranded.entries["thread-1"]!.relabel = "committed";
    writeFileSync(fixture.backupPath, JSON.stringify(stranded));

    // The user types, then a reroute is attempted against the unproven manifest.
    const active = new Database(fixture.dbPath);
    active.run("UPDATE threads SET first_user_message = 'hello', has_user_event = 1 WHERE id = 'thread-1'");
    active.close();

    // Reported as an integrity refusal with nothing applied, which is how this layer
    // surfaces a state it will not guess at.
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 0, failed: true, failureReason: "integrity" });
    // Nothing was rewritten: the row and its manifest are exactly as they were.
    const untouched = new Database(fixture.dbPath, { readonly: true });
    expect(untouched.query("SELECT model_provider, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", has_user_event: 1 });
    untouched.close();
  });

  test("restores an event OpenCodex authored even after legacy recovery returns the tuple", () => {
    // The history the audit rounds kept circling: route writes opencodex/vscode/1, legacy
    // recovery pulls it back to openai/vscode/1, and the row now wears its ORIGINAL tuple
    // carrying an event OpenCodex wrote. The classifier has to read the committed marker
    // plus the route's expected event rather than the tuple, or restore keeps a 1 the user
    // never generated. A pure classifier input cannot express this - it needs the real
    // route and the real recovery.
    const fixture = makeFixture({ includeLegacy: true });

    // The fixture's rollout omits `source`, which makes restore refuse during rollout
    // preflight before the classifier is ever consulted - a test that passes on that
    // refusal would stay green with a broken classifier. Write the matching source so the
    // real path runs.
    appendFileSync(fixture.rollout, JSON.stringify({
      type: "session_meta",
      payload: { id: "thread-1", model_provider: "openai", source: "vscode" },
    }) + "\n");

    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const routed = new Database(fixture.dbPath, { readonly: true });
    expect(routed.query("SELECT model_provider, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "opencodex", has_user_event: 1 });
    routed.close();

    // Legacy recovery returns provider to openai and leaves the event flag at 1.
    restoreLegacyOpenaiHistory(fixture.dbPath);
    const recovered = new Database(fixture.dbPath, { readonly: true });
    expect(recovered.query("SELECT model_provider, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", has_user_event: 1 });
    recovered.close();

    // Restore must put the event back to the recorded original: the route expected a 1, so
    // that 1 is OpenCodex's, not the user's.
    const result = syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath);
    const restored = new Database(fixture.dbPath, { readonly: true });
    const row = restored.query<{ model_provider: string; source: string; has_user_event: number }, []>(
      "SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-1'",
    ).get()!;
    restored.close();

    // The classifier reads the committed marker plus the route's expected event rather than
    // the tuple, so the 1 is returned to 0 and the manifest is consumed.
    // `files: 0` because the appended metadata already names openai/vscode; the database
    // row is what this history put wrong.
    expect(result).toEqual({ rows: 1, files: 0 });
    expect(row).toEqual({ model_provider: "openai", source: "vscode", has_user_event: 0 });
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  describe("restore classifier state matrix", () => {
    // has_user_event has two writers, so the verdict is decided by which tuple the row
    // wears plus the entry's recorded provenance. This table is the whole contract; the
    // end-to-end tests above prove two of its rows against real databases.
    const entry = (over: Partial<Parameters<typeof restoredUserEventFor>[1]> = {}) => ({
      id: "t", rolloutPath: "/tmp/r.jsonl",
      modelProvider: "openai", source: "vscode", hasUserEvent: 0 as 0 | 1,
      ...over,
    });
    const row = (provider: string, source: string, event: 0 | 1, message: string | null = "hi") => ({
      id: "t", rollout_path: "/tmp/r.jsonl",
      model_provider: provider, source, has_user_event: event, first_user_message: message,
    });

    const cases: Array<[string, ReturnType<typeof row>, ReturnType<typeof entry>, 0 | 1 | null]> = [
      // A - exactly the recorded original.
      ["A: untouched original restores its own value", row("openai", "vscode", 0), entry(), 0],
      // B - the expected post-image; OpenCodex wrote it, so the manifest is authoritative.
      ["B: routed post-image restores the recorded 0", row("opencodex", "vscode", 1), entry({ hadFirstUserMessage: true }), 0],
      ["B: routed post-image of a null-message row", row("opencodex", "vscode", 0, null), entry({ hadFirstUserMessage: false }), 0],
      ["B: exec legacy bridge is still recognized", row("openai", "cli", 1), entry({ modelProvider: "opencodex", source: "exec", hasUserEvent: 1 }), 1],
      // C - original tuple with 0 to 1 drift, decided by provenance.
      ["C: relabel none is user activity", row("openai", "vscode", 1), entry({ relabel: "none", hadFirstUserMessage: false }), 1],
      ["C: committed whose route expected 1 is OpenCodex's own", row("openai", "vscode", 1), entry({ relabel: "committed", hadFirstUserMessage: true }), 0],
      ["C: committed whose route expected 0 cannot be OpenCodex's", row("openai", "vscode", 1), entry({ relabel: "committed", hadFirstUserMessage: false }), 1],
      ["C: pending with an expected-0 route is decidable", row("openai", "vscode", 1), entry({ relabel: "pending", hadFirstUserMessage: false }), 1],
      ["C: pending with an expected-1 route is undecidable", row("openai", "vscode", 1), entry({ relabel: "pending", hadFirstUserMessage: true }), null],
      ["C: legacy entry with drift refuses, as dev does", row("openai", "vscode", 1), entry({ hadFirstUserMessage: true }), null],
      // Reverse drift is foreign under every provenance: nothing in this system clears the
      // flag, so a baseline that moved down is a decision this manifest does not own.
      ["reverse drift refuses even with a none marker", row("openai", "vscode", 0), entry({ hasUserEvent: 1, relabel: "none" }), null],
      ["C: exec-origin cannot be reached by legacy return", row("opencodex", "exec", 1), entry({ modelProvider: "opencodex", source: "exec", relabel: "pending", hadFirstUserMessage: true }), 1],
      // D - routed tuple with drift; no provenance needed.
      ["D: drift on the routed tuple is the user's", row("opencodex", "vscode", 1), entry({ relabel: "pending", hadFirstUserMessage: false }), 1],
      // An exec-origin row at opencodex/cli/1 is B, not D: routeExec always writes 1, so
      // that IS the expected post-image and the recorded value is authoritative.
      ["B: exec-origin post-image is opencodex/cli/1", row("opencodex", "cli", 1), entry({ modelProvider: "opencodex", source: "exec", hadFirstUserMessage: false }), 0],
      // Neither shape - a foreign decision this manifest does not own.
      ["reverse drift never restores", row("openai", "vscode", 0), entry({ hasUserEvent: 1, relabel: "committed" }), null],
      ["a different provider is foreign", row("anthropic", "vscode", 0), entry(), null],
      ["a different source is foreign", row("openai", "cli", 0), entry(), null],
    ];

    for (const [name, observed, recorded, expected] of cases) {
      test(name, () => {
        expect(restoredUserEventFor(observed, recorded)).toBe(expected);
      });
    }
  });

  test("preserves a first user message that arrived after routing (#3026)", () => {
    // Routing derives the post-image has_user_event from the message AT SNAPSHOT TIME. A
    // restore that recomputes it from the message as it is NOW reads the user's first
    // message as OpenCodex's own write and erases the activity.
    const fixture = makeFixture();
    const db = new Database(fixture.dbPath);
    db.run("UPDATE threads SET first_user_message = NULL, has_user_event = 0 WHERE id = 'thread-1'");
    db.close();

    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });

    // The user types for the first time while the row is routed.
    const active = new Database(fixture.dbPath);
    active.run("UPDATE threads SET first_user_message = 'hello', has_user_event = 1 WHERE id = 'thread-1'");
    active.close();

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const restored = new Database(fixture.dbPath, { readonly: true });
    // Provenance restored, activity kept: OpenCodex owns provider and source, the user owns
    // this flag, and the routing write for this entry produced a 0.
    expect(restored.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", source: "vscode", has_user_event: 1 });
    restored.close();
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test("restores a legacy manifest that predates the snapshot fields", () => {
    // Every manifest already on disk lacks hadFirstUserMessage and relabel. Refusing them
    // would brick exactly the population this fix exists to repair, so an entry without the
    // fields must restore on the pre-existing behaviour.
    const fixture = makeFixture();
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });

    // Rewrite the manifest in the v1 shape, dropping both new fields.
    const manifest = JSON.parse(readFileSync(fixture.backupPath, "utf8")) as {
      version: number;
      entries: Record<string, Record<string, unknown>>;
    };
    manifest.version = 1;
    for (const entry of Object.values(manifest.entries)) {
      delete entry.hadFirstUserMessage;
      delete entry.relabel;
    }
    writeFileSync(fixture.backupPath, JSON.stringify(manifest));

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const restored = new Database(fixture.dbPath, { readonly: true });
    expect(restored.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", source: "vscode", has_user_event: 0 });
    restored.close();
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test("does not route a new database row that was not captured in the manifest snapshot", () => {
    const fixture = makeFixture();
    const lateRollout = join(fixture.rollout, "..", "late-rollout.jsonl");
    writeFileSync(lateRollout, JSON.stringify({
      type: "session_meta",
      payload: { id: "thread-late", model_provider: "openai", source: "cli" },
    }) + "\n");
    setBeforeHistoryApplyTransactionForTests(() => {
      const late = new Database(fixture.dbPath);
      late.run("INSERT INTO threads VALUES ('thread-late', ?, 'openai', 'cli', 'late', 1)", lateRollout);
      late.close();
    });

    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const manifest = JSON.parse(readFileSync(fixture.backupPath, "utf8"));
    expect(Object.keys(manifest.entries)).toEqual(["thread-1"]);
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-late'").get())
      .toEqual({ model_provider: "openai" });
    db.close();
    expect(latestSessionMetaPayload(lateRollout).model_provider).toBe("openai");

    setBeforeHistoryApplyTransactionForTests(undefined);
    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const restored = new Database(fixture.dbPath, { readonly: true });
    expect(restored.query("SELECT model_provider FROM threads WHERE id = 'thread-late'").get())
      .toEqual({ model_provider: "openai" });
    restored.close();
  });

  test("appends a new session_meta instead of rewriting line 1, preserving inode and prior content", () => {
    const { dbPath, backupPath, rollout } = makeFixture();
    const inodeBefore = statSync(rollout).ino;
    const before = readFileSync(rollout, "utf8");
    const beforeLineCount = before.split("\n").filter(Boolean).length;

    const result = syncCodexHistoryProvider("opencodex", dbPath, backupPath);

    expect(result).toEqual({ rows: 1, files: 1 });
    // No temp+rename: the app caches the live append handle, so the inode must survive.
    expect(statSync(rollout).ino).toBe(inodeBefore);
    const after = readFileSync(rollout, "utf8");
    // Original bytes are a strict prefix: we only ever append, never rewrite or truncate.
    expect(after.startsWith(before)).toBe(true);
    // Exactly one new session_meta line was appended, and it carries the new provider.
    expect(after.split("\n").filter(Boolean).length).toBe(beforeLineCount + 1);
    expect(latestSessionMetaPayload(rollout).model_provider).toBe("opencodex");
    // The original first line is untouched.
    expect(JSON.parse(before.split("\n")[0])).toEqual(JSON.parse(after.split("\n")[0]));
  });

  test("appends this thread's own session_meta when the latest one belongs to a different thread id", () => {
    const { dbPath, backupPath, rollout } = makeFixture();
    // Simulate a forked rollout whose trailing session_meta embeds a *different* thread's id.
    const foreignLine = JSON.stringify({
      type: "session_meta",
      timestamp: "2026-01-02T00:00:00.000Z",
      payload: { id: "some-other-forked-thread", model_provider: "openai", cwd: "/tmp" },
    });
    appendFileSync(rollout, foreignLine + "\n");
    const before = readFileSync(rollout, "utf8");

    const result = syncCodexHistoryProvider("opencodex", dbPath, backupPath);

    // The append describes THIS thread — never a clone of the foreign record, which the app
    // would discard. Routing the row without the file left the pair unrestorable (#3026).
    expect(result.files).toBe(1);
    const after = readFileSync(rollout, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(latestSessionMetaPayload(rollout)).toMatchObject({ id: "thread-1", model_provider: "opencodex" });
    // The foreign thread's record is still there, exactly once, exactly as written.
    expect(after.split("\n").filter(Boolean).filter(line => line === foreignLine)).toHaveLength(1);
    const db = new Database(dbPath);
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "opencodex" });
    db.close();
  });

  test("rewrites line 1 in place (length-preserving) when reverting an opencodex-origin rollout, so a later first-line clone cannot resurrect opencodex", () => {
    const { dbPath, legacyRollout } = makeFixture({ includeLegacy: true });
    // Only the explicit legacy recovery command may force a bare routed row to OpenAI.
    const firstLineBefore = readFileSync(legacyRollout, "utf8").split("\n")[0];
    const inodeBefore = statSync(legacyRollout).ino;

    const result = restoreLegacyOpenaiHistory(dbPath);
    expect(result.rows).toBe(1);

    const afterRestore = readFileSync(legacyRollout, "utf8");
    const firstLineAfter = afterRestore.split("\n")[0];
    // Line 1 now says openai, byte length preserved, inode unchanged (no truncate / no rename).
    expect(JSON.parse(firstLineAfter).payload.model_provider).toBe("openai");
    expect(Buffer.byteLength(firstLineAfter)).toBe(Buffer.byteLength(firstLineBefore));
    expect(statSync(legacyRollout).ino).toBe(inodeBefore);

    // Simulate the Codex app cloning line 1 and re-appending it (git/memory-mode update path).
    const cloned = JSON.parse(firstLineAfter);
    cloned.timestamp = "2026-02-01T00:00:00.000Z";
    cloned.payload.git = { branch: "main" };
    appendFileSync(legacyRollout, JSON.stringify(cloned) + "\n");

    expect(latestSessionMetaPayload(legacyRollout).model_provider).toBe("openai");
  });

  test("patches line 1 even when the first session_meta line is larger than the read chunk (big base_instructions)", () => {
    const dir = join(tmpdir(), `ocx-bighead-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const rollout = join(dir, "rollout.jsonl");
    const big = "x".repeat(200_000); // > 64KiB read chunk, forces the probe to grow
    writeFileSync(rollout, [
      JSON.stringify({ type: "session_meta", payload: { id: "big-1", model_provider: "opencodex", source: "cli", cwd: dir, base_instructions: big } }),
      JSON.stringify({ type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "live turn keep me" } }),
    ].join("\n") + "\n");
    const dbPath = join(dir, "state_5.sqlite");
    const db = new Database(dbPath);
    db.run(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model_provider TEXT NOT NULL, source TEXT NOT NULL, first_user_message TEXT NOT NULL, has_user_event INTEGER NOT NULL DEFAULT 0)`);
    db.run(`INSERT INTO threads VALUES ('big-1', ?, 'opencodex', 'cli', 'hi', 1)`, rollout);
    db.close();
    const firstLineBefore = readFileSync(rollout, "utf8").split("\n")[0];

    restoreLegacyOpenaiHistory(dbPath);

    const firstLineAfter = readFileSync(rollout, "utf8").split("\n")[0];
    expect(JSON.parse(firstLineAfter).payload.model_provider).toBe("openai");
    expect(Buffer.byteLength(firstLineAfter)).toBe(Buffer.byteLength(firstLineBefore));
    expect(readFileSync(rollout, "utf8").includes("live turn keep me")).toBe(true);
  });

  test("a multibyte character split across the 64KiB first-line read survives the patch", () => {
    const dir = join(tmpdir(), "ocx-splithead-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(16).slice(2));
    mkdirSync(dir, { recursive: true });
    const rollout = join(dir, "rollout.jsonl");
    const marker = "测";
    const key = '"base_instructions":"';
    const skeleton = JSON.stringify({
      type: "session_meta",
      payload: { id: "split-1", model_provider: "opencodex", source: "cli", cwd: dir, base_instructions: "" },
    });
    const insertAt = skeleton.indexOf(key) + key.length;
    const boundary = 1 << 16;
    const line = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "split-1",
        model_provider: "opencodex",
        source: "cli",
        cwd: dir,
        base_instructions: "x".repeat(boundary - insertAt) + marker,
      },
    });
    const encoded = Buffer.from(line);
    expect(encoded.subarray(boundary, boundary + Buffer.byteLength(marker)).toString()).toBe(marker);
    writeFileSync(rollout, line + "\n" + JSON.stringify({
      type: "event_msg", timestamp: "2026-01-01T00:00:00.000Z", payload: { message: "after the split" },
    }) + "\n");
    const dbPath = join(dir, "state_5.sqlite");
    const db = new Database(dbPath);
    db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model_provider TEXT NOT NULL, source TEXT NOT NULL, first_user_message TEXT NOT NULL, has_user_event INTEGER NOT NULL DEFAULT 0)");
    db.run("INSERT INTO threads VALUES ('split-1', ?, 'opencodex', 'cli', 'hi', 1)", rollout);
    db.close();
    restoreLegacyOpenaiHistory(dbPath);
    const restored = readFileSync(rollout, "utf8");
    const firstLine = restored.split("\n")[0];
    expect(firstLine.includes(marker)).toBe(true);
    expect(JSON.parse(firstLine).payload.model_provider).toBe("openai");
    expect(Buffer.byteLength(firstLine)).toBe(Buffer.byteLength(line));
    expect(restored.includes("after the split")).toBe(true);
  });


  test("maps resumable Codex threads back to openai", () => {
    const { dbPath, backupPath, rollout } = makeFixture();
    syncCodexHistoryProvider("opencodex", dbPath, backupPath);

    const result = syncCodexHistoryProvider("openai", dbPath, backupPath);

    expect(result).toEqual({ rows: 1, files: 1 });
    const db = new Database(dbPath);
    expect(db.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-1'").get()).toEqual({
      model_provider: "openai",
      source: "vscode",
      has_user_event: 0,
    });
    db.close();
    expect(latestSessionMetaPayload(rollout).model_provider).toBe("openai");
    expect(existsSync(backupPath)).toBe(false);
  });

  test("does not consume a history backup written for a different Codex state DB", () => {
    const first = makeFixture();
    const second = makeFixture();
    syncCodexHistoryProvider("opencodex", first.dbPath, first.backupPath);

    const manifestBefore = readFileSync(first.backupPath);
    expect(syncCodexHistoryProvider("openai", second.dbPath, first.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });

    expect(existsSync(first.backupPath)).toBe(true);
    expect(readFileSync(first.backupPath).equals(manifestBefore)).toBe(true);
    const db = new Database(second.dbPath);
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "openai" });
    db.close();
  });

  test("promotes opencodex exec threads to app-visible cli source and restores their exact routed provenance", () => {
    const { dbPath, backupPath, execRollout } = makeFixture({ includeExec: true });

    const result = syncCodexHistoryProvider("opencodex", dbPath, backupPath);

    expect(result).toEqual({ rows: 2, files: 2 });
    let db = new Database(dbPath);
    expect(db.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-2'").get()).toEqual({
      model_provider: "opencodex",
      source: "cli",
      has_user_event: 1,
    });
    db.close();
    expect(latestSessionMetaPayload(execRollout).source).toBe("cli");

    const restore = syncCodexHistoryProvider("openai", dbPath, backupPath);

    expect(restore).toEqual({ rows: 2, files: 2 });
    db = new Database(dbPath);
    expect(db.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-2'").get()).toEqual({
      model_provider: "opencodex",
      source: "exec",
      has_user_event: 0,
    });
    db.close();
    expect(latestSessionMetaPayload(execRollout).model_provider).toBe("opencodex");
    expect(latestSessionMetaPayload(execRollout).source).toBe("exec");
    expect(existsSync(backupPath)).toBe(false);
    expect(countPendingOpencodexHistory(dbPath, backupPath)).toEqual({ pendingRows: 0, backupEntries: 0 });
  });

  test("leaves no-backup routed-provider history byte-identical during native restore", () => {
    const { dbPath, backupPath, legacyRollout } = makeFixture({ includeLegacy: true });
    const databaseBefore = readFileSync(dbPath);
    const rolloutBefore = readFileSync(legacyRollout);

    const result = syncCodexHistoryProvider("openai", dbPath, backupPath);

    expect(result).toEqual({ rows: 0, files: 0 });
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT model_provider, source FROM threads WHERE id = 'thread-3'").get()).toEqual({
      model_provider: "opencodex",
      source: "cli",
    });
    db.close();
    expect(readFileSync(dbPath).equals(databaseBefore)).toBe(true);
    expect(readFileSync(legacyRollout).equals(rolloutBefore)).toBe(true);
    expect(existsSync(backupPath)).toBe(false);
  });

  test("uses preserved JSON padding to restore a first-line provider after an older forced relabel", () => {
    const { dbPath, backupPath, legacyRollout } = makeFixture({ includeLegacy: true });
    restoreLegacyOpenaiHistory(dbPath);

    // Simulate a surviving manifest from an interrupted old restore. Its trailing metadata was
    // already repaired, but line 1 still carries the shortened OpenAI provider plus padding.
    appendFileSync(legacyRollout, JSON.stringify({
      type: "session_meta",
      timestamp: "2026-02-02T00:00:00.000Z",
      payload: { id: "thread-3", model_provider: "opencodex", source: "exec" },
    }) + "\n");
    writeFileSync(backupPath, JSON.stringify({
      version: 1,
      stateDbPath: dbPath,
      entries: {
        "thread-3": {
          id: "thread-3",
          rolloutPath: legacyRollout,
          modelProvider: "opencodex",
          source: "exec",
          hasUserEvent: 1,
        },
      },
    }));

    expect(syncCodexHistoryProvider("openai", dbPath, backupPath)).toEqual({ rows: 1, files: 1 });
    const first = JSON.parse(readFileSync(legacyRollout, "utf8").split("\n")[0]);
    expect(first.payload.model_provider).toBe("opencodex");
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT model_provider, source FROM threads WHERE id = 'thread-3'").get())
      .toEqual({ model_provider: "opencodex", source: "exec" });
    db.close();
    expect(existsSync(backupPath)).toBe(false);
  });

  test("fails closed before mutation for malformed or mismatched backup provenance", () => {
    const malformed = makeFixture({ includeLegacy: true });
    const malformedDbBefore = readFileSync(malformed.dbPath);
    const malformedRolloutBefore = readFileSync(malformed.legacyRollout);
    writeFileSync(malformed.backupPath, JSON.stringify({
      version: 1,
      stateDbPath: malformed.dbPath,
      entries: {
        "thread-3": {
          id: "thread-3",
          rolloutPath: malformed.legacyRollout,
          modelProvider: "opencodex",
          hasUserEvent: 1,
        },
      },
    }));
    const malformedManifestBefore = readFileSync(malformed.backupPath);

    expect(syncCodexHistoryProvider("openai", malformed.dbPath, malformed.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });
    expect(readFileSync(malformed.dbPath).equals(malformedDbBefore)).toBe(true);
    expect(readFileSync(malformed.legacyRollout).equals(malformedRolloutBefore)).toBe(true);
    expect(readFileSync(malformed.backupPath).equals(malformedManifestBefore)).toBe(true);

    const mismatched = makeFixture({ includeLegacy: true });
    writeFileSync(mismatched.backupPath, JSON.stringify({
      version: 1,
      stateDbPath: mismatched.dbPath,
      entries: {
        "thread-3": {
          id: "thread-3",
          rolloutPath: mismatched.rollout,
          modelProvider: "opencodex",
          source: "cli",
          hasUserEvent: 1,
        },
      },
    }));
    const mismatchedDbBefore = readFileSync(mismatched.dbPath);
    const mismatchedRolloutBefore = readFileSync(mismatched.rollout);
    const mismatchedManifestBefore = readFileSync(mismatched.backupPath);
    expect(syncCodexHistoryProvider("openai", mismatched.dbPath, mismatched.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });
    expect(readFileSync(mismatched.dbPath).equals(mismatchedDbBefore)).toBe(true);
    expect(readFileSync(mismatched.rollout).equals(mismatchedRolloutBefore)).toBe(true);
    expect(readFileSync(mismatched.backupPath).equals(mismatchedManifestBefore)).toBe(true);

    const forward = makeFixture();
    writeFileSync(forward.backupPath, "{not-json");
    const forwardDbBefore = readFileSync(forward.dbPath);
    const forwardRolloutBefore = readFileSync(forward.rollout);
    const forwardManifestBefore = readFileSync(forward.backupPath);
    expect(syncCodexHistoryProvider("opencodex", forward.dbPath, forward.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });
    expect(readFileSync(forward.dbPath).equals(forwardDbBefore)).toBe(true);
    expect(readFileSync(forward.rollout).equals(forwardRolloutBefore)).toBe(true);
    expect(readFileSync(forward.backupPath).equals(forwardManifestBefore)).toBe(true);

    const missingRollout = makeFixture({ includeLegacy: true });
    rmSync(missingRollout.legacyRollout);
    writeFileSync(missingRollout.backupPath, JSON.stringify({
      version: 1,
      stateDbPath: missingRollout.dbPath,
      entries: {
        "thread-3": {
          id: "thread-3",
          rolloutPath: missingRollout.legacyRollout,
          modelProvider: "opencodex",
          source: "exec",
          hasUserEvent: 1,
        },
      },
    }));
    const missingDbBefore = readFileSync(missingRollout.dbPath);
    const missingManifestBefore = readFileSync(missingRollout.backupPath);
    expect(syncCodexHistoryProvider("openai", missingRollout.dbPath, missingRollout.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });
    expect(readFileSync(missingRollout.dbPath).equals(missingDbBefore)).toBe(true);
    expect(readFileSync(missingRollout.backupPath).equals(missingManifestBefore)).toBe(true);
  });

  test("refuses a manifest whose current row is neither its OpenCodex post-image nor its target", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    const changed = new Database(fixture.dbPath);
    changed.run("UPDATE threads SET model_provider = 'other' WHERE id = 'thread-1'");
    changed.close();
    const databaseBefore = readFileSync(fixture.dbPath);
    const rolloutBefore = readFileSync(fixture.rollout);
    const manifestBefore = readFileSync(fixture.backupPath);

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });
    expect(readFileSync(fixture.dbPath).equals(databaseBefore)).toBe(true);
    expect(readFileSync(fixture.rollout).equals(rolloutBefore)).toBe(true);
    expect(readFileSync(fixture.backupPath).equals(manifestBefore)).toBe(true);
  });

  test("preserves a newer same-id rollout provider decision instead of overwriting it", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    appendFileSync(fixture.rollout, JSON.stringify({
      type: "session_meta",
      timestamp: "2026-03-01T00:00:00.000Z",
      payload: { id: "thread-1", model_provider: "custom", source: "vscode" },
    }) + "\n");
    const databaseBefore = readFileSync(fixture.dbPath);
    const rolloutBefore = readFileSync(fixture.rollout);
    const manifestBefore = readFileSync(fixture.backupPath);

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 0, failed: true, failureReason: "integrity" });
    expect(readFileSync(fixture.dbPath).equals(databaseBefore)).toBe(true);
    expect(readFileSync(fixture.rollout).equals(rolloutBefore)).toBe(true);
    expect(readFileSync(fixture.backupPath).equals(manifestBefore)).toBe(true);
    expect(latestSessionMetaPayload(fixture.rollout).model_provider).toBe("custom");
  });

  test("compensates a same-id provider append that races strict restore's own append", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    appendFileSync(fixture.rollout, JSON.stringify({
      type: "event_msg",
      timestamp: "2026-02-28T00:00:00.000Z",
      payload: { type: "user_message", message: "비ASCII 경합 기준 🧪" },
    }) + "\n");
    setBeforeStrictHistoryRolloutAppendForTests(() => {
      appendFileSync(fixture.rollout, JSON.stringify({
        type: "session_meta",
        timestamp: "2026-03-01T00:00:00.000Z",
        payload: { id: "thread-1", model_provider: "custom", source: "vscode" },
      }) + "\n");
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 1, failed: true, failureReason: "integrity" });
    expect(existsSync(fixture.backupPath)).toBe(true);
    expect(latestSessionMetaPayload(fixture.rollout).model_provider).toBe("custom");
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "opencodex" });
    db.close();
  });

  test("reports ambiguous file progress when a strict append lands before a write fault", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    setAfterStrictHistoryRolloutAppendForTests(() => {
      throw Object.assign(new Error("append finalization failed"), { code: "EPERM" });
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 1, failed: true, failureReason: "integrity" });
    expect(existsSync(fixture.backupPath)).toBe(true);
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "opencodex" });
    db.close();
  });

  test("preflights every rollout before mutating the first entry of a multi-entry restore", () => {
    const fixture = makeFixture({ includeExec: true });
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    rmSync(fixture.execRollout);
    const databaseBefore = readFileSync(fixture.dbPath);
    const firstRolloutBefore = readFileSync(fixture.rollout);
    const manifestBefore = readFileSync(fixture.backupPath);

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 0, files: 0, failed: true, failureReason: "integrity" });
    expect(readFileSync(fixture.dbPath).equals(databaseBefore)).toBe(true);
    expect(readFileSync(fixture.rollout).equals(firstRolloutBefore)).toBe(true);
    expect(readFileSync(fixture.backupPath).equals(manifestBefore)).toBe(true);
  });

  test("keeps provenance when the conditional database restore loses its compare-and-swap", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    const guarded = new Database(fixture.dbPath);
    guarded.exec(`
      CREATE TRIGGER ignore_history_restore
      BEFORE UPDATE OF model_provider, source, has_user_event ON threads
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);
    guarded.close();
    const manifestBefore = readFileSync(fixture.backupPath);
    const rolloutBefore = readFileSync(fixture.rollout);

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ failed: true, failureReason: "integrity" });
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "opencodex" });
    db.close();
    expect(readFileSync(fixture.rollout).equals(rolloutBefore)).toBe(true);
    expect(readFileSync(fixture.backupPath).equals(manifestBefore)).toBe(true);
  });

  test("does not delete a manifest replaced after exact restore readback", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    const replacement = JSON.parse(readFileSync(fixture.backupPath, "utf8"));
    replacement.revision = "newer";
    setBeforeHistoryBackupConsumeForTests(() => {
      writeFileSync(fixture.backupPath, JSON.stringify(replacement));
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 1, files: 1, failed: true, failureReason: "integrity" });
    expect(JSON.parse(readFileSync(fixture.backupPath, "utf8")).revision).toBe("newer");
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", source: "vscode", has_user_event: 0 });
    db.close();
  });

  test("keeps the manifest when the database target changes after restore readback", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    setBeforeHistoryBackupConsumeForTests(() => {
      const changed = new Database(fixture.dbPath);
      changed.run("UPDATE threads SET model_provider = 'custom' WHERE id = 'thread-1'");
      changed.close();
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 1, files: 1, failed: true, failureReason: "integrity" });
    expect(existsSync(fixture.backupPath)).toBe(true);
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "custom" });
    db.close();
  });

  test("keeps the manifest when a newer same-id rollout provider lands after readback", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    setBeforeHistoryBackupConsumeForTests(() => {
      appendFileSync(fixture.rollout, JSON.stringify({
        type: "session_meta",
        timestamp: "2026-03-02T00:00:00.000Z",
        payload: { id: "thread-1", model_provider: "custom", source: "vscode" },
      }) + "\n");
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 1, files: 1, failed: true, failureReason: "integrity" });
    expect(existsSync(fixture.backupPath)).toBe(true);
    expect(latestSessionMetaPayload(fixture.rollout).model_provider).toBe("custom");
  });

  test("consumes the manifest when a foreign-id session_meta lands after restore readback", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    // The same last-moment race as the same-id case above, except the arriving record belongs
    // to another thread. The app discards it, so it is not a newer decision to protect.
    setBeforeHistoryBackupConsumeForTests(() => {
      appendFileSync(fixture.rollout, JSON.stringify({
        type: "session_meta",
        timestamp: "2026-03-04T00:00:00.000Z",
        payload: { id: "parent-thread", model_provider: "custom", source: "exec" },
      }) + "\n");
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test("restores a forked rollout that trails its parent thread's session_meta", () => {
    const fixture = makeFixture();
    expect(syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });

    // A forked/branched session appends the SOURCE thread's session_meta after its own.
    // codex-rs `apply_session_meta_from_item` ignores a record whose payload id is not the
    // canonical thread id, so this line is ordinary rollout content, not an integrity fault.
    appendFileSync(fixture.rollout, JSON.stringify({
      type: "session_meta",
      timestamp: "2026-03-03T00:00:00.000Z",
      payload: { id: "parent-thread", model_provider: "openai", source: "cli" },
    }) + "\n");

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider, source FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai", source: "vscode" });
    db.close();
    expect(latestSessionMetaPayload(fixture.rollout)).toMatchObject({
      id: "thread-1",
      model_provider: "openai",
      source: "vscode",
    });
    expect(existsSync(fixture.backupPath)).toBe(false);
  });

  test("leaves a foreign trailing session_meta untouched while restoring its own", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    const parentLine = JSON.stringify({
      type: "session_meta",
      timestamp: "2026-03-03T00:00:00.000Z",
      payload: { id: "parent-thread", model_provider: "opencodex", source: "exec" },
    });
    appendFileSync(fixture.rollout, parentLine + "\n");

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toEqual({ rows: 1, files: 1 });
    // The parent's record still says what it said: restore repairs this thread only.
    const lines = readFileSync(fixture.rollout, "utf8").split("\n").filter(Boolean);
    expect(lines.filter(line => line === parentLine)).toHaveLength(1);
  });

  test("reports applied permission progress when manifest finalization is denied", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    setBeforeHistoryBackupConsumeForTests(() => {
      throw Object.assign(new Error("finalization denied"), { code: "EPERM" });
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 1, files: 1, failed: true, failureReason: "permission" });
    expect(existsSync(fixture.backupPath)).toBe(true);
    const db = new Database(fixture.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get())
      .toEqual({ model_provider: "openai" });
    db.close();
  });

  test("reports applied busy progress when manifest finalization cannot complete", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    setBeforeHistoryBackupConsumeForTests(() => {
      throw Object.assign(new Error("finalization busy"), { code: "EBUSY" });
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 1, files: 1, failed: true, failureReason: "busy" });
    expect(existsSync(fixture.backupPath)).toBe(true);
  });

  test("reports applied integrity progress for an unclassified finalization failure", () => {
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    setBeforeHistoryBackupConsumeForTests(() => {
      throw new Error("finalization failed without a recoverable code");
    });

    expect(syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath))
      .toMatchObject({ rows: 1, files: 1, failed: true, failureReason: "integrity" });
    expect(existsSync(fixture.backupPath)).toBe(true);
  });

  test("explicitly recovers legacy opencodex user rows to openai", () => {
    const { dbPath, execRollout, legacyRollout } = makeFixture({ includeExec: true, includeLegacy: true });

    const result = restoreLegacyOpenaiHistory(dbPath);

    expect(result).toEqual({ rows: 2, files: 2 });
    const db = new Database(dbPath);
    expect(db.query("SELECT model_provider, source FROM threads WHERE id = 'thread-3'").get()).toEqual({
      model_provider: "openai",
      source: "cli",
    });
    expect(db.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-2'").get()).toEqual({
      model_provider: "openai",
      source: "cli",
      has_user_event: 1,
    });
    db.close();
    expect(latestSessionMetaPayload(execRollout).model_provider).toBe("openai");
    expect(latestSessionMetaPayload(execRollout).source).toBe("cli");
    expect(latestSessionMetaPayload(legacyRollout).model_provider).toBe("openai");
  });
});

describe("history lock retry", () => {
  const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

  test("isRecoverableHistoryError recognizes lock/busy shapes and rejects hard errors", () => {
    expect(isRecoverableHistoryError(busy())).toBe(true);
    expect(isRecoverableHistoryError(Object.assign(new Error("x"), { code: "SQLITE_LOCKED" }))).toBe(true);
    expect(isRecoverableHistoryError(Object.assign(new Error("x"), { code: "EBUSY" }))).toBe(true);
    expect(isRecoverableHistoryError(new Error("database is locked"))).toBe(true);
    expect(isRecoverableHistoryError(new Error("permission denied"))).toBe(true);
    expect(isRecoverableHistoryError(new Error("malformed database schema"))).toBe(false);
    expect(isRecoverableHistoryError(new TypeError("undefined is not a function"))).toBe(false);
  });

  test("classifies exhausted history failures for restore callers", () => {
    expect(classifyRecoverableHistoryError(Object.assign(new Error("x"), { code: "SQLITE_BUSY" }))).toBe("busy");
    expect(classifyRecoverableHistoryError(Object.assign(new Error("x"), { code: "EACCES" }))).toBe("permission");
    expect(classifyRecoverableHistoryError(new Error("malformed database schema"))).toBeNull();
  });

  test("withHistoryRetry succeeds after one recoverable failure, sleeping between attempts", () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = withHistoryRetry(() => {
      calls++;
      if (calls === 1) throw busy();
      return { rows: 3, files: 2 };
    }, { sleepFn: ms => sleeps.push(ms) });

    expect(result).toEqual({ rows: 3, files: 2 });
    expect(calls).toBe(2);
    expect(sleeps.length).toBe(1);
  });

  test("withHistoryRetry returns null when the lock never clears (callers surface failed:true)", () => {
    let calls = 0;
    const result = withHistoryRetry(() => {
      calls++;
      throw busy();
    }, { sleepFn: () => {} });

    expect(result).toBeNull();
    expect(calls).toBe(2);
  });

  test("syncCodexHistoryProvider reports why the retry budget died", () => {
    // Only manifest-backed work writes. Seed one real routed transition before holding SQLite.
    const fixture = makeFixture();
    syncCodexHistoryProvider("opencodex", fixture.dbPath, fixture.backupPath);
    const holder = new Database(fixture.dbPath);
    holder.exec("BEGIN IMMEDIATE");
    try {
      const result = syncCodexHistoryProvider("openai", fixture.dbPath, fixture.backupPath);
      expect(result.failed).toBe(true);
      expect(result.failureReason).toBe("busy");
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
  });

  test("withHistoryRetry rethrows hard errors immediately", () => {
    let calls = 0;
    expect(() =>
      withHistoryRetry(() => {
        calls++;
        throw new Error("malformed database schema");
      }, { sleepFn: () => {} }),
    ).toThrow("malformed database schema");
    expect(calls).toBe(1);
  });
});

describe("Design B migration helpers", () => {
  test("no-op snapshot rejects adjacent NTFS-sized database identities", () => {
    const fixture = makeFixture();
    const backup = historyBackupPathFor(fixture.dbPath);
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    noopSnapshotArtifacts.add(backup);
    const id = 9_007_199_254_740_992n;
    const real = fs.statSync;
    let replaced = false;
    const stat = spyOn(fs, "statSync").mockImplementation(((path, options) => {
      const result = options?.bigint ? real(path, { bigint: true }) : real(path);
      const ino = id + (replaced ? 1n : 0n);
      return samePath(path, fixture.dbPath) ? Object.assign(Object.create(Object.getPrototypeOf(result)), result,
        { ino: options?.bigint ? ino : Number(ino) }) : result;
    }) as typeof fs.statSync);
    setAfterNoopPendingCountForTests(() => { replaced = true; });
    try { expect(snapshotCodexHistoryNoop(fixture.dbPath, backup)).toMatchObject({ kind: "unknown", reason: "snapshot-race" }); }
    finally { setAfterNoopPendingCountForTests(undefined); stat.mockRestore(); }
  });
  test("strict no-op snapshots distinguish absence from manifest uncertainty", () => {
    const dir = join(tmpdir(), `ocx-history-noop-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state_5.sqlite");
    const backupPath = historyBackupPathFor(dbPath);
    noopSnapshotArtifacts.add(backupPath);
    noopSnapshotArtifacts.add(dir);
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({
      kind: "unknown", reason: "database-absent",
      stateDbPresent: false, backupPresent: false,
    });
    writeFileSync(backupPath, JSON.stringify({ version: 1, stateDbPath: dbPath, entries: {} }));
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({
      kind: "unknown", reason: "database-absent", stateDbPresent: false, backupPresent: true,
    });
    writeFileSync(backupPath, "{not-json");
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({ kind: "unknown", reason: "manifest-read" });
    writeFileSync(backupPath, JSON.stringify({ version: 1, stateDbPath: join(dir, "other.sqlite"), entries: {} }));
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({ kind: "unknown", reason: "manifest-foreign" });
    writeFileSync(backupPath, JSON.stringify({ version: 1, entries: {} }));
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({ kind: "unknown", reason: "manifest-schema" });
    writeFileSync(backupPath, JSON.stringify({
      version: 1,
      stateDbPath: dbPath,
      entries: { "thread-1": { id: "wrong-id", rolloutPath: "r", modelProvider: "openai", source: "cli", hasUserEvent: 1 } },
    }));
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({ kind: "unknown", reason: "manifest-schema" });
    rmSync(backupPath, { force: true });
    mkdirSync(backupPath);
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({ kind: "unknown", reason: "manifest-read" });
  });

  test("strict no-op snapshots reject every invalid provenance shape", () => {
    const dir = join(tmpdir(), `ocx-history-noop-schema-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state_5.sqlite");
    const backupPath = historyBackupPathFor(dbPath);
    const rolloutPath = join(dir, "rollout.jsonl");
    noopSnapshotArtifacts.add(backupPath);
    noopSnapshotArtifacts.add(dir);
    for (const invalid of INVALID_HISTORY_BACKUP_FIXTURES) {
      const manifest = validHistoryBackupFixture(dbPath, rolloutPath);
      invalid.mutate(manifest);
      writeFileSync(backupPath, JSON.stringify(manifest));
      expect(snapshotCodexHistoryNoop(dbPath, backupPath), invalid.name)
        .toMatchObject({ kind: "unknown", reason: "manifest-schema" });
      expect(countPendingOpencodexHistory(dbPath, backupPath), invalid.name)
        .toEqual({ pendingRows: 0, backupEntries: 0, failed: true, failureReason: "integrity" });
    }
  });

  test("a missing database with a valid nonempty manifest remains pending", () => {
    const dir = join(tmpdir(), `ocx-history-noop-pending-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state_5.sqlite");
    const backupPath = historyBackupPathFor(dbPath);
    noopSnapshotArtifacts.add(backupPath);
    noopSnapshotArtifacts.add(dir);
    const rolloutPath = join(dir, "rollout.jsonl");
    writeFileSync(backupPath, JSON.stringify({
      version: 1,
      stateDbPath: dbPath,
      entries: {
        "thread-1": { id: "thread-1", rolloutPath, modelProvider: "openai", source: "cli", hasUserEvent: 1 },
      },
    }));
    expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({
      kind: "work-pending", pendingRows: 0, backupEntries: 1,
      stateDbPresent: false, backupPresent: true,
    });
  });

  test("a WAL commit after the pending count invalidates a no-op snapshot", () => {
    const dir = join(tmpdir(), `ocx-history-noop-wal-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "state_5.sqlite");
    const backupPath = historyBackupPathFor(dbPath);
    noopSnapshotArtifacts.add(backupPath);
    noopSnapshotArtifacts.add(dir);
    const seed = new Database(dbPath);
    try {
      seed.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT,
          model_provider TEXT,
          source TEXT,
          has_user_event INTEGER,
          first_user_message TEXT
        );
      `);
      seed.run(
        "INSERT INTO threads VALUES (?, ?, 'openai', 'cli', 1, 'seed')",
        ["openai-row", join(dir, "openai-rollout.jsonl")],
      );
    } finally {
      seed.close();
    }

    setAfterNoopPendingCountForTests(() => {
      const writer = new Database(dbPath);
      try {
        writer.exec("PRAGMA journal_mode = WAL");
        writer.run(
          "INSERT INTO threads VALUES (?, ?, 'opencodex', 'cli', 1, 'raced')",
          ["raced-opencodex-row", join(dir, "raced-rollout.jsonl")],
        );
      } finally {
        writer.close();
      }
    });

    try {
      expect(snapshotCodexHistoryNoop(dbPath, backupPath)).toMatchObject({
        kind: "unknown",
        reason: "snapshot-race",
        stateDbPresent: true,
        backupPresent: false,
      });
    } finally {
      setAfterNoopPendingCountForTests(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

  test("withHistoryRetry honors a custom attempts budget", () => {
    let calls = 0;
    const result = withHistoryRetry(() => {
      calls++;
      if (calls < 4) throw busy();
      return "ok";
    }, { sleepFn: () => {}, attempts: 4 });

    expect(result).toBe("ok");
    expect(calls).toBe(4);
  });

  test("withHistoryRetry attempts:1 never sleeps and fails fast", () => {
    const sleeps: number[] = [];
    let calls = 0;
    const result = withHistoryRetry(() => {
      calls++;
      throw busy();
    }, { sleepFn: ms => sleeps.push(ms), attempts: 1 });

    expect(result).toBeNull();
    expect(calls).toBe(1);
    expect(sleeps.length).toBe(0);
  });

  test("countPendingOpencodexHistory excludes unknown-provenance routed rows from automatic work", () => {
    const { dbPath, backupPath, execRollout, legacyRollout } = makeFixture({ includeExec: true, includeLegacy: true });
    const databaseBefore = readFileSync(dbPath);
    const execBefore = readFileSync(execRollout);
    const legacyBefore = readFileSync(legacyRollout);

    const before = countPendingOpencodexHistory(dbPath, backupPath);
    expect(before.failed).toBeUndefined();
    expect(before).toEqual({ pendingRows: 0, backupEntries: 0 });

    const migrated = migrateHistoryToOpenai(dbPath, backupPath);
    expect(migrated).toEqual({ rows: 0, files: 0 });
    expect(readFileSync(dbPath).equals(databaseBefore)).toBe(true);
    expect(readFileSync(execRollout).equals(execBefore)).toBe(true);
    expect(readFileSync(legacyRollout).equals(legacyBefore)).toBe(true);

    const after = countPendingOpencodexHistory(dbPath, backupPath);
    expect(after.pendingRows).toBe(0);
    expect(after.backupEntries).toBe(0);

    // Idempotent: a second migration is a no-op.
    const again = migrateHistoryToOpenai(dbPath, backupPath);
    expect(again.rows).toBe(0);
    expect(again.ejectedRows ?? 0).toBe(0);
  });

  test("countPendingOpencodexHistory classifies changed manifest targets as integrity failures", () => {
    const databaseFixture = makeFixture();
    syncCodexHistoryProvider("opencodex", databaseFixture.dbPath, databaseFixture.backupPath);
    const changed = new Database(databaseFixture.dbPath);
    changed.run("UPDATE threads SET model_provider = 'custom' WHERE id = 'thread-1'");
    changed.close();
    expect(countPendingOpencodexHistory(databaseFixture.dbPath, databaseFixture.backupPath))
      .toEqual({ pendingRows: 0, backupEntries: 1, failed: true, failureReason: "integrity" });

    const rolloutFixture = makeFixture();
    syncCodexHistoryProvider("opencodex", rolloutFixture.dbPath, rolloutFixture.backupPath);
    appendFileSync(rolloutFixture.rollout, JSON.stringify({
      type: "session_meta",
      timestamp: "2026-03-01T00:00:00.000Z",
      payload: { id: "thread-1", model_provider: "custom", source: "vscode" },
    }) + "\n");
    expect(countPendingOpencodexHistory(rolloutFixture.dbPath, rolloutFixture.backupPath))
      .toEqual({ pendingRows: 0, backupEntries: 1, failed: true, failureReason: "integrity" });
    expect(countPendingOpencodexHistory(
      rolloutFixture.dbPath,
      rolloutFixture.backupPath,
      { validateRestoreTargets: false },
    )).toEqual({ pendingRows: 0, backupEntries: 1 });
    const canonicalBackupPath = historyBackupPathFor(rolloutFixture.dbPath);
    noopSnapshotArtifacts.add(canonicalBackupPath);
    writeFileSync(canonicalBackupPath, readFileSync(rolloutFixture.backupPath));
    expect(snapshotCodexHistoryNoop(rolloutFixture.dbPath, canonicalBackupPath))
      .toMatchObject({ kind: "work-pending", pendingRows: 0, backupEntries: 1 });
    expect(syncCodexHistoryProvider("openai", rolloutFixture.dbPath, rolloutFixture.backupPath))
      .toMatchObject({ rows: 0, files: 0, failed: true, failureReason: "integrity" });
  });

  test("countPendingOpencodexHistory returns zeros for a missing DB", () => {
    const missing = join(tmpdir(), `ocx-none-${Date.now()}`, "state_5.sqlite");
    const result = countPendingOpencodexHistory(missing, join(tmpdir(), "no-backup.json"));
    expect(result).toEqual({ pendingRows: 0, backupEntries: 0 });
  });

  // Byte-identity covers the rollout and the main DB file; the no-write guarantee itself
  // lives in the code path (the gate returns before withHistoryRetry ever opens a writer).
  test("migrateHistoryToOpenai steady state leaves rollouts and the main DB file byte-identical", () => {
    const { dbPath, backupPath, rollout } = makeFixture(); // only an openai-tagged row, no backup
    const rolloutBefore = readFileSync(rollout, "utf8");
    const dbBefore = readFileSync(dbPath);

    const result = migrateHistoryToOpenai(dbPath, backupPath);

    expect(result).toEqual({ rows: 0, files: 0 });
    expect(readFileSync(rollout, "utf8")).toBe(rolloutBefore);
    expect(readFileSync(dbPath).equals(dbBefore)).toBe(true);
  });

  test("migrateHistoryToOpenai restores only manifest-backed pending metadata", () => {
    const { dbPath, backupPath } = makeFixture();
    syncCodexHistoryProvider("opencodex", dbPath, backupPath);

    const result = migrateHistoryToOpenai(dbPath, backupPath);

    expect(result.failed).toBeUndefined();
    expect(result.rows).toBe(1);
    const db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT model_provider, source, has_user_event FROM threads WHERE id = 'thread-1'").get()).toEqual({
      model_provider: "openai",
      source: "vscode",
      has_user_event: 0,
    });
    db.close();
  });

  test("a missing DB with a leftover backup manifest does not satisfy the steady-state gate", () => {
    const dir = join(tmpdir(), `ocx-reinstall-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const missingDb = join(dir, "state_5.sqlite");
    const backupPath = join(dir, "codex-history-backup.json");
    writeFileSync(backupPath, JSON.stringify({
      version: 1,
      stateDbPath: missingDb,
      entries: { "thread-1": { id: "thread-1", rolloutPath: join(dir, "r.jsonl"), modelProvider: "openai", source: "cli", hasUserEvent: 1 } },
    }));

    const pending = countPendingOpencodexHistory(missingDb, backupPath);
    expect(pending.backupEntries).toBe(1); // gate must see this and NOT report a provable no-op
    expect(pending).toMatchObject({ failed: true, failureReason: "integrity" });

    // Work cannot converge without its bound database; the manifest remains retry evidence.
    const result = migrateHistoryToOpenai(missingDb, backupPath);
    expect(result).toEqual({
      rows: 0,
      files: 0,
      failed: true,
      failureReason: "integrity",
      // The specific condition travels with the result: an operator can tell a missing
      // database from a manifest that needs manual resolution.
      integrityCode: "history_state_database_missing",
    });
    expect(existsSync(backupPath)).toBe(true);
  });

  test("syncCodexHistoryProvider openai with skipWhenProvablyNoop skips writes in steady state but still restores pending rows", () => {
    const steady = makeFixture();
    const steadyBefore = readFileSync(steady.rollout, "utf8");
    const skipped = syncCodexHistoryProvider("openai", steady.dbPath, steady.backupPath, { skipWhenProvablyNoop: true });
    expect(skipped).toEqual({ rows: 0, files: 0 });
    expect(readFileSync(steady.rollout, "utf8")).toBe(steadyBefore);

    const pending = makeFixture();
    syncCodexHistoryProvider("opencodex", pending.dbPath, pending.backupPath);
    const restored = syncCodexHistoryProvider("openai", pending.dbPath, pending.backupPath, { skipWhenProvablyNoop: true });
    expect(restored.rows).toBe(1);
    const db = new Database(pending.dbPath, { readonly: true });
    expect(db.query("SELECT model_provider FROM threads WHERE id = 'thread-1'").get()).toEqual({ model_provider: "openai" });
    db.close();
  });
});

/**
 * #4442: Codex records some rollout paths with the Win32 extended-length prefix
 * (`\\?\C:\...`) and others without. Both spellings name the same file, but the
 * integrity check compared them literally and failed intact sessions. The identity
 * leaf strips the prefix before resolving, and the manifest filename keeps a
 * legacy-name fallback so a backup written under the pre-fix identity is still
 * discovered. These tests fake win32 to pin the path shapes directly; the real
 * platform is restored after each one.
 */
describe("Windows history path identity (#4442)", () => {
  const originalPlatform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform });
  });
  const fakeWin32 = () => {
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  };

  test("treats extended-length-prefixed spellings as the same file", () => {
    fakeWin32();
    expect(sameCodexHistoryPath(
      "\\\\?\\C:\\Users\\a\\.codex\\sessions\\r.jsonl",
      "C:\\Users\\a\\.codex\\sessions\\r.jsonl",
    )).toBe(true);
    // The case-insensitive contract still holds across the prefix boundary.
    expect(sameCodexHistoryPath(
      "c:\\users\\a\\r.jsonl",
      "\\\\?\\C:\\Users\\A\\r.jsonl",
    )).toBe(true);
    // The UNC form maps to its bare-share spelling.
    expect(sameCodexHistoryPath(
      "\\\\?\\UNC\\server\\share\\r.jsonl",
      "\\\\server\\share\\r.jsonl",
    )).toBe(true);
    // Prefix normalization must not collapse genuinely different files.
    expect(sameCodexHistoryPath(
      "\\\\?\\C:\\Users\\a\\r.jsonl",
      "C:\\Users\\a\\other.jsonl",
    )).toBe(false);
    // An archived_sessions move is a real path change, not a spelling alias (#4442
    // keeps those cases out of this fix by design).
    expect(sameCodexHistoryPath(
      "\\\\?\\C:\\Users\\a\\.codex\\archived_sessions\\r.jsonl",
      "C:\\Users\\a\\.codex\\sessions\\r.jsonl",
    )).toBe(false);
  });

  test("hashes both spellings to one backup id while keeping the pre-fix id reachable", () => {
    fakeWin32();
    const plain = "C:\\Users\\a\\.codex\\state_5.sqlite";
    const prefixed = "\\\\?\\C:\\Users\\a\\.codex\\state_5.sqlite";
    expect(codexHistoryBackupId(prefixed)).toBe(codexHistoryBackupId(plain));
    // The prefixed spelling hashed to a DIFFERENT manifest name before #4442; that is
    // the file a machine that recorded the prefix already has on disk, so the legacy
    // id must stay computable. Plain spellings are untouched by the whole change.
    expect(legacyCodexHistoryBackupId(prefixed)).not.toBe(codexHistoryBackupId(prefixed));
    expect(legacyCodexHistoryBackupId(plain)).toBe(codexHistoryBackupId(plain));
  });

  test("discovers a manifest named under the pre-#4442 identity and never replaces it silently", () => {
    fakeWin32();
    const stateDb = "\\\\?\\C:\\Users\\a\\.codex\\state_5.sqlite";
    const canonical = historyBackupPathFor(stateDb);
    const legacy = legacyHistoryBackupPathFor(stateDb);
    expect(legacy).not.toBe(canonical);

    const present = new Set<string>([legacy]);
    const exists = (path: string) => present.has(path);
    // Only the legacy name exists: it still shadows the database, so restore and
    // no-op probes keep finding its provenance instead of reading it as absent.
    expect(resolveExistingHistoryBackupPath(stateDb, exists)).toBe(legacy);
    // Both names exist (conflicting old/new manifests): the canonical manifest wins
    // and the legacy file is left in place — kept, never silently replaced.
    present.add(canonical);
    expect(resolveExistingHistoryBackupPath(stateDb, exists)).toBe(canonical);
    expect(present.has(legacy)).toBe(true);
    // Neither exists: a new manifest is written under the canonical name.
    present.clear();
    expect(resolveExistingHistoryBackupPath(stateDb, exists)).toBe(canonical);
  });
});

describe("Codex history injection preflight on a WAL store with no live writer", () => {
  /**
   * The store the issue describes: `journal_mode=wal` recorded in the database header, and
   * no `-wal`/`-shm` on disk because the last writer closed cleanly.
   *
   * The sidecars are removed explicitly rather than left to close semantics. Whether a clean
   * close unlinks them or truncates them to zero bytes varies by platform, and this fixture
   * has to mean "no sidecar is present" on every runner for the assertions below to be about
   * the preflight rather than about the host.
   */
  function checkpointedWalFixture(options?: { includeLegacy?: boolean }) {
    const fixture = makeFixture(options);
    noopSnapshotArtifacts.add(join(fixture.dbPath, ".."));
    const db = new Database(fixture.dbPath);
    db.exec("PRAGMA journal_mode = wal");
    db.close();
    rmSync(`${fixture.dbPath}-wal`, { force: true });
    rmSync(`${fixture.dbPath}-shm`, { force: true });
    return fixture;
  }

  /** What SQLite answers when it needs the `-shm` and may not create one. */
  const missingSharedMemory = () => Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });

  test("reaches a verdict on a cleanly-closed WAL store rather than the catch-all refusal", () => {
    const fixture = checkpointedWalFixture();
    // No forced failure here: whichever way this runner's SQLite build answers a bare
    // read-only open of a checkpointed WAL store, the operator must get a real answer.
    expect(preflightCodexHistoryInjection(true, false, fixture.dbPath)).toBeNull();
  });

  test("admits the immutable read when no sidecar is on disk", () => {
    const fixture = checkpointedWalFixture();
    setStateDbPreflightOpenFailureForTests(missingSharedMemory);
    expect(preflightCodexHistoryInjection(true, false, fixture.dbPath)).toBeNull();
  });

  test("the fallback still produces the paginated refusal it exists to produce", () => {
    // The narrowing must not cost the preflight its evidence: the same store that refuses
    // through a normal open has to refuse through the fallback, or the fix would trade a
    // spurious refusal for a config transition over history Codex owns.
    const fixture = checkpointedWalFixture({ includeLegacy: true });
    const db = new Database(fixture.dbPath);
    db.run("ALTER TABLE threads ADD COLUMN history_mode TEXT DEFAULT 'legacy'");
    db.run("UPDATE threads SET history_mode='paginated' WHERE id='thread-3'");
    db.close();
    rmSync(`${fixture.dbPath}-wal`, { force: true });
    rmSync(`${fixture.dbPath}-shm`, { force: true });
    setStateDbPreflightOpenFailureForTests(missingSharedMemory);
    expect(preflightCodexHistoryInjection(false, false, fixture.dbPath)).toBe("history_paginated_requires_native_writer");
  });

  test.each(["-wal", "-shm"])("STILL refuses when a %s sidecar is present", (suffix) => {
    const fixture = checkpointedWalFixture();
    // A `-wal` holds committed content an immutable connection would not read, and a `-shm`
    // means a writer is attached. Either one makes the snapshot potentially stale, so the
    // refusal has to stand even though the open failure looks identical.
    writeFileSync(`${fixture.dbPath}${suffix}`, "");
    setStateDbPreflightOpenFailureForTests(missingSharedMemory);
    expect(preflightCodexHistoryInjection(true, false, fixture.dbPath)).toBe("history_injection_preflight_unavailable");
  });

  test("STILL refuses when the open failed for some other reason", () => {
    const fixture = checkpointedWalFixture();
    // Absent sidecars do not make every open failure recoverable. A permission error is not
    // the missing-shared-memory condition, and reading around it with an immutable snapshot
    // would be guessing at a store this process cannot open.
    setStateDbPreflightOpenFailureForTests(() => Object.assign(new Error("access to the database file is denied"), { code: "SQLITE_PERM" }));
    expect(preflightCodexHistoryInjection(true, false, fixture.dbPath)).toBe("history_injection_preflight_unavailable");
  });

  test("covers the first read, which is where macOS raises the missing shared memory", () => {
    // `sqlite3_open_v2` never reads page 1, so a WAL header is not inspected until the first
    // prepare. On macOS that is where the absent `-shm` is discovered; the guarded attempt
    // had already returned, the failure landed in the caller, and a healthy store got the
    // catch-all refusal #4943 was supposed to remove. Linux cannot show this: its SQLite
    // materializes both sidecars on that same read and never fails.
    const fixture = checkpointedWalFixture();
    const phases: string[] = [];
    setStateDbPreflightOpenFailureForTests((_path, phase) => {
      phases.push(String(phase));
      return phase === "first-read" ? missingSharedMemory() : undefined;
    });
    // A failure raised at the first read has to reach the same verdict as one raised at open,
    expect(preflightCodexHistoryInjection(true, false, fixture.dbPath)).toBeNull();
    // and the attempt has to actually offer that phase: before this fix only "open" existed,
    // which is exactly why the platform that fails later was not covered.
    expect(phases).toEqual(["open", "first-read"]);
  });
});
