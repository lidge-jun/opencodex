/**
 * The pending file: what it holds, which of it a reader keeps, and which files it refuses to act on.
 * The kill matrix is integration-crash-recovery.test.ts.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { IntegrationIO } from "../../src/integrations/config-io";
import type { PendingOperation } from "../../src/integrations/journal";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, overwriteIntegrationCoordinated, recoverIntegrationCoordinated,
  restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import { CRASH_CONFIG, CRASH_MODEL } from "../helpers/integration-crash-child";
import { interruptLatestChange } from "../helpers/interrupted-integration";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ORIGINAL = '{\n  "user_note": "keep"\n}\n';
let root: string;
let home: string;
let store: IntegrationStateStore;
let configPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-pending-operation-"));
  home = join(root, "home");
  store = createIntegrationStateStore(join(root, "store", "integrations"));
  configPath = install("opencode");
});
afterEach(() => { removeTreeWithRetry(root); });

function install(clientId: "opencode" | "pi"): string {
  const path = INTEGRATION_CLIENTS[clientId].configPath({}, home);
  mkdirSync(INTEGRATION_CLIENTS[clientId].detectDir({}, home), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, ORIGINAL);
  return path;
}
function input(extra: { io?: IntegrationIO; clientId?: "opencode" | "pi"; store?: IntegrationStateStore } = {}) {
  return { clientId: "opencode" as const, models: [CRASH_MODEL], config: CRASH_CONFIG, port: 10100, env: {}, home, store, ...extra };
}
const text = () => readFileSync(configPath, "utf8");
const pendingNames = () => readdirSync(store.root).filter(name => name.startsWith("pending-"));
const pendingPath = () => join(store.root, pendingNames()[0]!);

async function applied(): Promise<void> {
  expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
}
/** Interrupt a finished apply, then let "change" edit the pending file. */
async function interrupted(change: (pending: Record<string, unknown> & PendingOperation) => void = () => {}): Promise<string> {
  await applied();
  interruptLatestChange(store, "opencode", text());
  const pending = JSON.parse(readFileSync(pendingPath(), "utf8")) as Record<string, unknown> & PendingOperation;
  change(pending);
  const written = JSON.stringify(pending);
  writeFileSync(pendingPath(), written);
  return written;
}

describe("the pending file of a change", () => {
  test("the backup is flushed before it, so an undo survives what the change survives", async () => {
    const flushed: bigint[] = [];
    const sync = fs.fsyncSync;
    const spy = spyOn(fs, "fsyncSync").mockImplementation(descriptor => {
      flushed.push(fs.fstatSync(descriptor, { bigint: true }).ino);
      sync(descriptor);
    });
    let pending = 0n;
    const io = store.io();
    try {
      expect((await applyIntegrationCoordinated(input({ io: {
        ...io,
        writeText: (path, next, expected) => { pending = statSync(pendingPath(), { bigint: true }).ino; io.writeText(path, next, expected); },
      } }))).ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const snapshot = store.readSnapshot(store.listOperations("opencode")[0]!);
    if (snapshot.kind !== "stored") throw new Error("the change has no backup");
    const backup = flushed.indexOf(statSync(snapshot.path, { bigint: true }).ino);
    expect(backup).toBeGreaterThanOrEqual(0);
    expect(backup).toBeLessThan(flushed.indexOf(pending));
  });

  test("is on disk before the client file is touched, private, and gone after the row", async () => {
    const seen: Array<{ step: string; pending: number; client: string }> = [];
    const io = store.io();
    const note = (step: string) => { seen.push({ step, pending: pendingNames().length, client: text() === ORIGINAL ? "old" : "new" }); };
    const outcome = await applyIntegrationCoordinated(input({ io: {
      ...io,
      writeText: (path, next, expected) => {
        note("write");
        const pending = JSON.parse(readFileSync(pendingPath(), "utf8")) as PendingOperation;
        expect(pending).toMatchObject({ version: 1, pid: process.pid, before: ORIGINAL, nextText: next, priorRecord: null });
        expect(pending.entry.opId).toBe(pending.record!.opId);
        if (process.platform !== "win32") expect(statSync(pendingPath()).mode & 0o777).toBe(0o600);
        io.writeText(path, next, expected);
      },
      putRecord: record => { note("own"); io.putRecord(record); },
      appendJournal: entry => { note("row"); io.appendJournal(entry); },
    } }));
    expect(outcome.ok).toBe(true);
    expect(seen).toEqual([
      { step: "write", pending: 1, client: "old" }, { step: "own", pending: 1, client: "new" }, { step: "row", pending: 1, client: "new" },
    ]);
    expect(pendingNames()).toEqual([]);
  });

  test("a change that cannot be written down first does not touch the client file", async () => {
    const refused = await applyIntegrationCoordinated(input({
      store: { ...store, beginPendingOperation: () => { throw new Error("disk full"); } },
    }));
    expect(refused).toMatchObject({ ok: false, reason: "write_failed" });
    expect(refused.message).toContain("disk full");
    expect({ text: text(), snapshots: store.countSnapshots("opencode"), rows: store.listOperations().length })
      .toEqual({ text: ORIGINAL, snapshots: 0, rows: 0 });
  });

  test("the marker of a change goes with a pending file that could not be written, and is no backup", async () => {
    await interrupted();
    const { entry, before, nextText, priorRecord } = JSON.parse(readFileSync(pendingPath(), "utf8")) as PendingOperation;
    // One backup and one marker: only the backup counts towards what retention reports.
    expect(readdirSync(join(store.root, "snapshots", "opencode")).sort()).toEqual([entry.opId, `${entry.opId}.pending`]);
    expect(store.countSnapshots("opencode")).toBe(1);

    const other = createIntegrationStateStore(join(root, "other", "integrations"));
    const record = { toJSON: () => { throw new Error("cannot be written"); } } as never;
    expect(() => other.beginPendingOperation({ entry, before, nextText, record, priorRecord })).toThrow("cannot be written");
    expect({ markers: readdirSync(join(other.root, "snapshots", "opencode")), pending: other.listPendingOperations() }).toEqual({ markers: [], pending: [] });
  });

  test("a write that failed before it changed anything leaves nothing to recover", async () => {
    const refused = await applyIntegrationCoordinated(input({
      io: { ...store.io(), writeText: () => { throw new Error("no space"); } },
    }));
    expect(refused).toMatchObject({ ok: false, reason: "write_failed" });
    expect({ text: text(), pending: pendingNames() }).toEqual({ text: ORIGINAL, pending: [] });
    expect(readdirSync(join(store.root, "snapshots", "opencode")).filter(name => name.endsWith(".pending"))).toEqual([]);
  });

  test("a write that failed after it landed is reported, and the next change settles it", async () => {
    const io = store.io();
    const refused = await applyIntegrationCoordinated(input({ io: {
      ...io, writeText: (path, next, expected) => { io.writeText(path, next, expected); throw new Error("late failure"); },
    } }));
    expect(refused).toMatchObject({ ok: false, reason: "write_failed", residual: true });
    expect(pendingNames()).toHaveLength(1);
    expect(await applyIntegrationCoordinated(input())).toMatchObject({ ok: true, changed: false, state: "current" });
    expect({ rows: store.listOperations().map(row => row.kind), pending: pendingNames() }).toEqual({ rows: ["apply"], pending: [] });
  });

  test("a save in the last moment before the file is replaced is kept, and the next change goes on from it", async () => {
    const edited = '{\n  "user_note": "saved meanwhile"\n}\n';
    const sync = fs.fsyncSync;
    // The new text is flushed after the writer has compared the file, and replaces it next.
    const spy = spyOn(fs, "fsyncSync").mockImplementation(descriptor => {
      sync(descriptor);
      if (fs.readdirSync(dirname(configPath)).some(name => name.endsWith(".tmp"))) writeFileSync(configPath, edited);
    });
    try {
      expect(await applyIntegrationCoordinated(input())).toMatchObject({ ok: false, message: expect.stringContaining("changed meanwhile") });
    } finally {
      spy.mockRestore();
    }
    expect({ text: text(), temporary: readdirSync(dirname(configPath)).filter(name => name.endsWith(".tmp")) }).toEqual({ text: edited, temporary: [] });
    await applied();
    expect(JSON.parse(text())).toMatchObject({ user_note: "saved meanwhile" });
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect({ text: text(), pending: pendingNames() }).toEqual({ text: edited, pending: [] });
  });

  test("a rollback leaves what somebody saved after the change", async () => {
    const io = store.io();
    let edited = "";
    const refused = await applyIntegrationCoordinated(input({ io: {
      ...io, putRecord: () => { writeFileSync(configPath, edited = text().replace("keep", "saved meanwhile")); throw new Error("ownership failed"); },
    } }));
    expect(refused).toMatchObject({ ok: false, residual: true });
    expect({ text: text(), saved: edited.includes("saved meanwhile") }).toEqual({ text: edited, saved: true });
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect({ text: text(), rows: store.listOperations().length, pending: pendingNames() }).toEqual({ text: edited, rows: 1, pending: [] });
  });

  test("a rollback that failed in the process is settled by the next change", async () => {
    const io = store.io();
    let writes = 0;
    const refused = await applyIntegrationCoordinated(input({ io: {
      ...io,
      writeText: (path, next, expected) => {
        if (writes++ > 0) throw new Error("rollback failed");
        io.writeText(path, next, expected);
      },
      putRecord: () => { throw new Error("ownership failed"); },
    } }));
    expect(refused).toMatchObject({ ok: false, residual: true });
    const left = text();
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect({ text: text(), owned: store.readRecordsStrict().opencode?.configPath, rows: store.listOperations().length, pending: pendingNames() })
      .toEqual({ text: left, owned: configPath, rows: 1, pending: [] });
  });

  test("a recovery that is interrupted itself starts again from the same file", async () => {
    const written = await interrupted();
    const io = store.io();
    const failing: Array<Partial<IntegrationIO>> = [
      { putRecord: () => { throw new Error("ownership failed"); } },
      { appendJournal: () => { throw new Error("history failed"); } },
    ];
    for (const seam of failing) {
      const refused = await recoverIntegrationCoordinated(input({ io: { ...io, ...seam } }));
      expect(refused).toMatchObject({ ok: false, reason: "unsafe", residual: true });
      expect(readFileSync(pendingPath(), "utf8")).toBe(written);
    }
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect(store.listOperations().map(row => row.kind)).toEqual(["apply"]);
  });

  test("an unreadable ownership file stops recovery and the change that asked for it", async () => {
    const written = await interrupted();
    const landed = text();
    const records = join(store.root, "records.json");
    writeFileSync(records, "{broken");
    expect(await disableIntegrationCoordinated(input())).toMatchObject({ ok: false, reason: "unsafe", residual: true });
    expect({ text: text(), records: readFileSync(records, "utf8"), pending: readFileSync(pendingPath(), "utf8") })
      .toEqual({ text: landed, records: "{broken", pending: written });
  });

  test("after a cleanup of the backups nothing is claimed, and the change leaves no file behind", async () => {
    await interrupted();
    const landed = text();
    // History does not list the operation yet, so a cleanup takes its backup, and would take every trace of a later one.
    expect(store.pruneSnapshots("opencode")).toEqual({ ok: true });
    expect(store.countSnapshots("opencode")).toBe(0);
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect({ text: text(), owned: store.readRecordsStrict().opencode, rows: store.listOperations(), pending: pendingNames() })
      .toEqual({ text: landed, owned: undefined, rows: [], pending: [] });
    expect((await overwriteIntegrationCoordinated(input())).ok).toBe(true);
    expect(store.countSnapshots("opencode")).toBe(1);
  });
});

describe("fields and versions this opencodex does not know", () => {
  test("unknown fields reach the history row and the ownership record, and stay there through later changes", async () => {
    await interrupted(pending => {
      Object.assign(pending, { futureTop: 1 });
      Object.assign(pending.entry, { futureEntry: { nested: [1, "two", null] } });
      Object.assign(pending.record!, { futureRecord: ["kept"] });
    });
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    const { opId } = store.listOperations("opencode")[0]!;
    expect(store.findCommittedOperation(opId)).toMatchObject({ futureEntry: { nested: [1, "two", null] } });
    expect(store.readRecordsStrict().opencode).toMatchObject({ futureRecord: ["kept"] });

    // Another client rewrites records.json and appends rows; a disable and its undo bring the record back whole.
    install("pi");
    expect((await applyIntegrationCoordinated(input({ clientId: "pi" }))).ok).toBe(true);
    expect(store.readRecordsStrict().opencode).toMatchObject({ futureRecord: ["kept"] });
    const disabled = await disableIntegrationCoordinated(input());
    if (!disabled.ok) throw new Error(disabled.message);
    expect((await restoreIntegrationCoordinated({ ...input(), opId: disabled.opId! })).ok).toBe(true);
    expect(store.readRecordsStrict().opencode).toMatchObject({ futureRecord: ["kept"] });
    expect(store.findCommittedOperation(opId)).toMatchObject({ futureEntry: { nested: [1, "two", null] } });
  });

  test("an unknown field does not survive only as long as recovery succeeds", async () => {
    const written = await interrupted(pending => { Object.assign(pending, { futureTop: { keep: true } }); });
    const io = { ...store.io(), putRecord: () => { throw new Error("not now"); } };
    expect((await recoverIntegrationCoordinated(input({ io })))?.ok).toBe(false);
    expect(readFileSync(pendingPath(), "utf8")).toBe(written);
  });

  test("a newer version is never touched, and only its own client waits for it", async () => {
    const written = await interrupted(pending => { Object.assign(pending, { version: 2, entry: { reshaped: true } }); });
    const landed = text();
    for (const change of [applyIntegrationCoordinated, disableIntegrationCoordinated]) {
      const refused = await change(input());
      expect(refused).toMatchObject({ ok: false, reason: "unsafe", residual: true });
      expect(refused.message).toContain("newer opencodex version");
    }
    expect({ text: text(), pending: readFileSync(pendingPath(), "utf8"), rows: store.listOperations().length })
      .toEqual({ text: landed, pending: written, rows: 0 });
    install("pi");
    expect((await applyIntegrationCoordinated(input({ clientId: "pi" }))).ok).toBe(true);
  });

  const damages: Array<[string, (valid: PendingOperation) => string]> = [
    ["half a file", valid => JSON.stringify(valid).slice(0, 200)],
    ["an empty file", () => ""],
    ["another kind of document", () => "[]"],
    ["no version", valid => JSON.stringify({ ...valid, version: undefined })],
    ["a result that is not the recorded text", valid => JSON.stringify({ ...valid, nextText: "{}" })],
    ["another client's operation", valid => JSON.stringify({ ...valid, entry: { ...valid.entry, clientId: "pi" } })],
    ["another file's operation", valid => JSON.stringify({ ...valid, entry: { ...valid.entry, configPath: "/elsewhere.json" } })],
    ["ownership of another operation", valid => JSON.stringify({ ...valid, record: { ...valid.record, opId: "other" } })],
  ];
  test.each(damages)("a damaged file (%s) is kept as evidence and does not decide anything", async (_name, damage) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await interrupted();
      const damaged = damage(JSON.parse(readFileSync(pendingPath(), "utf8")) as PendingOperation);
      const path = pendingPath();
      const landed = text();
      writeFileSync(path, damaged);
      expect(await recoverIntegrationCoordinated(input())).toBeNull();
      expect({ text: text(), kept: readFileSync(`${path}.corrupt`, "utf8"), pending: existsSync(path), rows: store.listOperations().length })
        .toEqual({ text: landed, kept: damaged, pending: false, rows: 0 });
      expect(store.readRecordsStrict().opencode).toBeUndefined();
      // The block is whole but nobody's, so it is never removed silently and an explicit overwrite still works.
      expect(await disableIntegrationCoordinated(input())).toMatchObject({ ok: false, reason: "conflict" });
      expect((await overwriteIntegrationCoordinated(input())).ok).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("a history file that ends in a torn row", () => {
  const torn = '{"opId":"11111111-1111-4111-8111-111111111111","clientId":"open';

  test("the next row is not swallowed by it", async () => {
    await applied();
    appendFileSync(join(store.root, "journal.jsonl"), torn);
    const disabled = await disableIntegrationCoordinated(input());
    if (!disabled.ok) throw new Error(disabled.message);
    expect(store.listOperations("opencode").map(row => row.kind)).toEqual(["disable", "apply"]);
    expect(store.findCommittedOperation(disabled.opId!)?.kind).toBe("disable");
    expect(readFileSync(join(store.root, "journal.jsonl"), "utf8")).toContain(`${torn}\n{"opId":"${disabled.opId}"`);
  });

  test("not even when another client tears its row while this one is being written", async () => {
    const journal = join(store.root, "journal.jsonl");
    await applied();
    const write = fs.writeFileSync;
    let raced = false;
    const spy = spyOn(fs, "writeFileSync").mockImplementation(((target: unknown, data: unknown, ...rest: unknown[]) => {
      if (!raced && typeof target === "number" && typeof data === "string" && data.includes('"kind":"disable"') && data.endsWith("}\n")) {
        raced = true;
        appendFileSync(journal, torn);
      }
      return (write as (...args: unknown[]) => void)(target, data, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(raced).toBe(true);
    expect(store.listOperations("opencode").map(row => row.kind)).toEqual(["disable", "apply"]);
  });

  test("a torn row proves its own operation was not committed", () => {
    mkdirSync(store.root, { recursive: true });
    writeFileSync(join(store.root, "journal.jsonl"), torn);
    expect(store.findCommittedOperation("11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(store.hasOperationRow("11111111-1111-4111-8111-111111111111")).toBe(false);
  });

  test("a row of a client this version does not know hides no commit of the others", async () => {
    await applied();
    const [entry] = store.listOperations("opencode");
    const journal = join(store.root, "journal.jsonl");
    const future = { ...entry!, opId: "future-op", clientId: "future-cli", priorRecord: { ...store.readRecordsStrict().opencode!, clientId: "future-cli" } };
    writeFileSync(journal, `${JSON.stringify(future)}
${readFileSync(journal, "utf8")}
${JSON.stringify({ ...future, opId: "future-2", kind: "merge" })}
`);
    expect(store.findCommittedOperation(entry!.opId)).toEqual(entry!);
    expect(store.findCommittedOperation("absent")).toBeNull();
    expect(store.findCommittedOperation("future-op")).toMatchObject({ clientId: "future-cli" });
    // A line that is no row of any version, or a damaged row of a known client, still proves nothing.
    for (const damaged of [{ clientId: "future-cli" }, { ...entry!, resultFingerprint: "x" }]) {
      writeFileSync(journal, `${JSON.stringify(damaged)}
${JSON.stringify(entry)}
`);
      expect(() => store.findCommittedOperation(entry!.opId)).toThrow(/invalid recovery metadata/);
    }
  });

  test("a row an earlier version glued to a torn one stays uncertain", () => {
    mkdirSync(store.root, { recursive: true });
    writeFileSync(join(store.root, "journal.jsonl"), `${torn}{"opId":"glued","clientId":"opencode"}\n`);
    expect(() => store.findCommittedOperation("glued")).toThrow(/incomplete/);
    expect(store.findCommittedOperation("other")).toBeNull();
  });

  test("only a complete row counts as the commit, and a damaged line does not hold recovery up", async () => {
    await interrupted();
    const { opId } = (JSON.parse(readFileSync(pendingPath(), "utf8")) as PendingOperation).entry;
    const damaged = [{ opId, broken: true }, { opId, clientId: "opencode", broken: true }, { opId, clientId: "opencode", configPath, at: "", snapshot: null }, null, 7]
      .map(line => `${JSON.stringify(line)}\n`).join("") + "{broken\n";
    writeFileSync(join(store.root, "journal.jsonl"), damaged);
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect({ owned: store.readRecordsStrict().opencode?.opId, pending: pendingNames() }).toEqual({ owned: opId, pending: [] });
    expect(store.listOperations("opencode").map(row => row.opId)).toEqual([opId]);
    expect(store.listOperations()).toHaveLength(1);
    expect(readFileSync(join(store.root, "journal.jsonl"), "utf8").startsWith(damaged)).toBe(true);
    // The recovered row and its backup are usable, not only listed.
    expect((await restoreIntegrationCoordinated({ ...input(), opId })).ok).toBe(true);
    expect(text()).toBe(ORIGINAL);
  });

  test("a stored backup without its path is no row", async () => {
    await interrupted();
    const { entry } = JSON.parse(readFileSync(pendingPath(), "utf8")) as PendingOperation;
    writeFileSync(join(store.root, "journal.jsonl"), `${JSON.stringify({ ...entry, snapshot: { kind: "stored" } })}\n`);
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect(store.readRecordsStrict().opencode?.opId).toBe(entry.opId);
    expect(store.listOperations("opencode")).toEqual([entry]);
    expect((await restoreIntegrationCoordinated({ ...input(), opId: entry.opId })).ok).toBe(true);
  });

  test("an unknown field named like a tombstone neither hides a row nor retires another", async () => {
    await applied();
    const [other] = store.listOperations("opencode");
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    expect((await applyIntegrationCoordinated(input())).ok).toBe(true);
    const { entry } = interruptLatestChange(store, "opencode", text());
    const pending = JSON.parse(readFileSync(pendingPath(), "utf8")) as PendingOperation;
    Object.assign(pending.entry, { tombstone: other!.opId });
    writeFileSync(pendingPath(), JSON.stringify(pending));
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect(store.listOperations("opencode").map(row => row.kind)).toEqual(["apply", "disable", "apply"]);
    expect(store.findOperation(other!.opId)).toEqual(other!);
    expect(store.hasOperationRow(entry.opId)).toBe(true);
    expect(store.findCommittedOperation(entry.opId)).toEqual(pending.entry);
  });

  test("a finished change whose pending file stayed does not take back what followed it", async () => {
    await applied();
    const { entry, record } = { entry: store.listOperations("opencode")[0]!, record: store.readRecordsStrict().opencode! };
    const landed = text();
    expect((await disableIntegrationCoordinated(input())).ok).toBe(true);
    const after = { text: text(), rows: store.listOperations("opencode") };
    // As an older version would leave it: the row is there, a later disable too, and the pending file is still around.
    store.beginPendingOperation({ entry, before: ORIGINAL, nextText: landed, record, priorRecord: null });
    expect(await recoverIntegrationCoordinated(input())).toBeNull();
    expect({ text: text(), rows: store.listOperations("opencode") }).toEqual(after);
    expect({ owned: store.readRecordsStrict().opencode, pending: pendingNames() }).toEqual({ owned: undefined, pending: [] });
  });

  test("a row of a newer version stays in history, and retention keeps its backup", async () => {
    await applied();
    const [row] = store.listOperations("opencode");
    writeFileSync(join(store.root, "journal.jsonl"), `${JSON.stringify({ ...row, kind: "future-kind", futureEntry: 1 })}\n`);
    expect(store.listOperations("opencode")).toEqual([{ ...row, kind: "future-kind", futureEntry: 1 }] as never);
    expect(store.hasOperationRow(row!.opId)).toBe(true);
    expect(store.pruneSnapshots("opencode")).toEqual({ ok: true });
    expect(store.readSnapshot(row!)).toMatchObject({ kind: "stored", text: ORIGINAL });
  });
});
