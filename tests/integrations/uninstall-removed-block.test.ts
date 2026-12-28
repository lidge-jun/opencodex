/**
 * An uninstall after the person took our entries out of a client's file by hand.
 *
 * The ownership record is all that is left then. It has to go without a write to the client's file, for every client,
 * and the cases where an entry could still be there have to keep it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupOwnedIntegrationsBeforeUninstall } from "../../src/cli/uninstall-integrations";
import { EXPORT_CLIENTS, kiloCandidatePath, kiloHomeDir } from "../../src/clients/config-export";
import { createClineIO } from "../../src/integrations/cline-io";
import { hermesProfileStore } from "../../src/integrations/hermes-profiles";
import { recoverInterruptedIntegrations } from "../../src/integrations/interrupted";
import { previewIntegration } from "../../src/integrations/mutation-plan";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "../../src/integrations/registry";
import { readIntegrationState } from "../../src/integrations/state";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegration, applyIntegrationCoordinated, disableIntegration, disableIntegrationCoordinated, restoreIntegrationCoordinated,
} from "../../src/integrations/writer";
import { CRASH_CONFIG, CRASH_MODEL } from "../helpers/integration-crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root: string;
let home: string;
let store: IntegrationStateStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-removed-block-"));
  home = join(root, "home");
  store = createIntegrationStateStore(join(root, "store", "integrations"));
});
afterEach(() => { removeTreeWithRetry(root); });

const input = (clientId: IntegrationClientId) => ({ clientId, models: [CRASH_MODEL], config: CRASH_CONFIG, port: 10100, env: {}, home, store });
const uninstall = () => cleanupOwnedIntegrationsBeforeUninstall({
  createStore: () => store, loadConfig: () => CRASH_CONFIG, loadModels: async () => [CRASH_MODEL], env: {}, home,
  disable: disableIntegrationCoordinated,
});
const pathOf = (clientId: IntegrationClientId) => INTEGRATION_CLIENTS[clientId].configPath({}, home);

async function connect(clientId: IntegrationClientId, text: string | null = null): Promise<string> {
  const path = pathOf(clientId);
  mkdirSync(INTEGRATION_CLIENTS[clientId].detectDir({}, home), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
  if (text !== null) writeFileSync(path, text);
  const applied = await applyIntegrationCoordinated(input(clientId));
  if (!applied.ok) throw new Error(applied.message);
  expect(store.readRecordsStrict()[clientId]?.configPath).toBe(path);
  return path;
}
/** Bytes and identity. A file that was replaced by the same text is another file. */
const fileState = (path: string) => existsSync(path)
  ? { text: readFileSync(path, "utf8"), inode: statSync(path, { bigint: true }).ino, changed: statSync(path, { bigint: true }).mtimeNs } : null;

/** A file of the person that never held an entry of ours. */
const OWN_FILE = { json: '{\n  "mine": [1, 2]\n}\n', json5: "// mine\n{ mine: 1, }\n", yaml: "# mine\nmine: 1\n", toml: "# mine\nmine = 1\n" };

/** Cline keeps a second file. Without one of the two its entries are only partly gone. */
const secondFileOf = (clientId: IntegrationClientId, path: string) => clientId === "cline" ? [join(dirname(path), "models.json")] : [];
/** Aside has one file per account and its own case below. The Copilot app has a database, and it and Gemini CLI their own test files. */
const CLIENTS = (Object.keys(INTEGRATION_CLIENTS) as IntegrationClientId[])
  .filter(clientId => !["aside", "github-copilot-app", "gemini-cli"].includes(clientId));

describe.each(CLIENTS)("%s", clientId => {
  test("an uninstall gives up the ownership and leaves the file alone", async () => {
    const path = await connect(clientId);
    const files = [path, ...secondFileOf(clientId, path)];
    for (const file of files) writeFileSync(file, OWN_FILE[EXPORT_CLIENTS[clientId].format as keyof typeof OWN_FILE]);
    const before = files.map(fileState);
    expect(readIntegrationState(input(clientId))).toMatchObject({ state: "absent", unifiedState: "off" });
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect({ files: files.map(fileState), records: store.readRecordsStrict(), pending: store.listPendingOperations() })
      .toEqual({ files: before, records: {}, pending: [] });
  });
  test("so does one after the whole file was deleted, without creating it again", async () => {
    const path = await connect(clientId);
    for (const file of [path, ...secondFileOf(clientId, path)]) rmSync(file);
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect({ exists: existsSync(path), records: store.readRecordsStrict() }).toEqual({ exists: false, records: {} });
  });
});

/** The names a person can give our entry. Where the record finds it by such a name, it looks removed. */
const renamed = (text: string) => text.replaceAll("opencodex", "mine").replaceAll("OpenCodex", "Mine");

describe.each(CLIENTS)("%s: our entry under another name", clientId => {
  test("still leads to the proxy, so an uninstall keeps the ownership or takes the entry out", async () => {
    const path = await connect(clientId);
    const files = [path, ...secondFileOf(clientId, path)];
    for (const file of files) writeFileSync(file, renamed(readFileSync(file, "utf8")));
    const texts = files.map(file => readFileSync(file, "utf8"));
    const record = store.readRecordsStrict()[clientId]!;
    const refused = await uninstall().then(() => null, (error: Error) => error.message);
    const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : "";
    if (refused === null) {
      expect(files.filter(file => read(file).includes("127.0.0.1:10100"))).toEqual([]);
    } else {
      expect({ texts: files.map(read), record: store.readRecordsStrict()[clientId] }).toEqual({ texts, record });
    }
  });
});

describe("profiles with a store of their own", () => {
  test("an Aside account and a named Hermes profile give up their ownership too", async () => {
    const aside = join(home, ".aside");
    const hermes = join(home, ".hermes", "profiles", "work");
    const targets = [
      { clientId: "aside" as const, store: createIntegrationStateStore(join(store.root, "aside-profiles", "1")), detectDir: join(aside, "u", "1"), name: "models.json" },
      { clientId: "hermes" as const, store: hermesProfileStore(store, "work"), detectDir: hermes, name: "config.yaml" },
    ];
    mkdirSync(aside, { recursive: true });
    writeFileSync(join(aside, "accounts.json"), JSON.stringify({ currentAccountId: 1, accounts: [{ id: 1 }] }));
    const before = targets.map(({ clientId, store: own, detectDir, name }) => {
      const configPath = join(detectDir, name);
      mkdirSync(detectDir, { recursive: true });
      expect(applyIntegration({ ...input(clientId), store: own, resolvedPaths: { configPath, detectDir } }).ok).toBe(true);
      writeFileSync(configPath, clientId === "aside" ? OWN_FILE.json : OWN_FILE.yaml);
      return { configPath, file: fileState(configPath) };
    });
    expect(await uninstall()).toEqual({ attempted: 2, changed: 2 });
    expect(targets.map(target => target.store.readRecordsStrict())).toEqual([{}, {}]);
    expect(before.map(({ configPath }) => fileState(configPath))).toEqual(before.map(({ file }) => file));
  });
});

describe("what the person is shown and can take back", () => {
  test("the preview names the ownership alone, and an undo claims nothing", async () => {
    const path = await connect("opencode");
    writeFileSync(path, OWN_FILE.json);
    const before = fileState(path);
    expect(previewIntegration(input("opencode"), { operation: "disable" })).toMatchObject({
      canApply: true, willChange: true, foreignEdit: "none", changes: [{ kind: "snapshot" }, { kind: "ownership" }, { kind: "journal" }],
    });
    const disabled = await disableIntegrationCoordinated(input("opencode"));
    expect(disabled).toMatchObject({ ok: true, changed: true, state: "absent" });
    expect(store.listOperations("opencode")[0]).toMatchObject({ kind: "disable", priorRecord: null });
    // Without an owner a second one has nothing to do.
    expect(previewIntegration(input("opencode"), { operation: "disable" })).toMatchObject({ canApply: true, willChange: false });
    expect(await disableIntegrationCoordinated(input("opencode"))).toMatchObject({ ok: true, changed: false });
    expect(fileState(path)).toEqual(before);
    if (!disabled.ok) throw new Error(disabled.message);
    expect(await restoreIntegrationCoordinated({ ...input("opencode"), opId: disabled.opId! })).toMatchObject({ ok: true });
    expect({ text: readFileSync(path, "utf8"), records: store.readRecordsStrict() }).toEqual({ text: OWN_FILE.json, records: {} });
  });

  test.each(["dropRecord", "appendJournal"] as const)("a failing %s keeps the ownership and the file", async step => {
    const path = await connect("opencode");
    writeFileSync(path, OWN_FILE.json);
    const [before, record] = [fileState(path), store.readRecordsStrict().opencode];
    const refused = disableIntegration({ ...input("opencode"), io: { ...store.io(), [step]: () => { throw new Error("disk full"); } } });
    expect(refused).toMatchObject({ ok: false, reason: "write_failed" });
    expect({ file: fileState(path), record: store.readRecordsStrict().opencode, pending: store.listPendingOperations() }).toEqual({ file: before, record, pending: [] });
  });

  test("a preview goes stale when only the ownership changed", async () => {
    writeFileSync(await connect("opencode"), OWN_FILE.json);
    const token = () => previewIntegration(input("opencode"), { operation: "disable" }).fingerprint;
    const before = token();
    expect(token()).toBe(before);
    store.putRecord({ ...store.readRecordsStrict().opencode!, opId: "another-operation" });
    expect(token()).not.toBe(before);
  });
});

describe("a process that died while it gave up the ownership", () => {
  const recover = () => recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env: {}, home, store });
  const kinds = (clientId: IntegrationClientId) => store.listOperations(clientId).map(row => row.kind);
  /** The newest history row, taken out of history again. */
  function takeRowBack(clientId: IntegrationClientId) {
    const entry = store.listOperations(clientId)[0]!;
    const journal = join(store.root, "journal.jsonl");
    writeFileSync(journal, readFileSync(journal, "utf8").split("\n").filter(line => !line.includes(entry.opId)).join("\n"));
    return entry;
  }
  /** Our file without our block, and the pending file of the change that was giving up its record. */
  async function interrupt(dropped: boolean) {
    const path = await connect("opencode");
    const ours = readFileSync(path, "utf8");
    writeFileSync(path, OWN_FILE.json);
    const priorRecord = store.readRecordsStrict().opencode!;
    expect(await disableIntegrationCoordinated(input("opencode"))).toMatchObject({ ok: true, changed: true });
    const entry = takeRowBack("opencode");
    if (!dropped) store.putRecord(priorRecord);
    store.beginPendingOperation({ entry, before: OWN_FILE.json, nextText: OWN_FILE.json, record: null, priorRecord });
    return { path, ours, priorRecord };
  }

  test("before the record was dropped: nothing happened, and the next uninstall does it", async () => {
    const { path, priorRecord } = await interrupt(false);
    const before = fileState(path);
    expect(await recover()).toEqual([]);
    expect({ record: store.readRecordsStrict().opencode, rows: kinds("opencode") }).toEqual({ record: priorRecord, rows: ["apply"] });
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect({ file: fileState(path), records: store.readRecordsStrict() }).toEqual({ file: before, records: {} });
  });

  test("before the record was dropped, and the block is back: the uninstall takes it out", async () => {
    const { path, ours } = await interrupt(false);
    writeFileSync(path, ours);
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect(existsSync(path) ? readFileSync(path, "utf8") : "").not.toContain("opencodex");
  });

  test("after the record was dropped: the change is finished, also beside an edit", async () => {
    const { path } = await interrupt(true);
    writeFileSync(path, OWN_FILE.json.replace("[1, 2]", "[3]"));
    const before = fileState(path);
    expect(await recover()).toEqual([]);
    expect({ file: fileState(path), records: store.readRecordsStrict(), rows: kinds("opencode") }).toEqual({ file: before, records: {}, rows: ["disable", "apply"] });
  });

  test("after the record was dropped, and a block is back: its only trace stays and the uninstall stops", async () => {
    const { path, ours } = await interrupt(true);
    for (const text of [ours, renamed(ours), "{ broken"]) {
      writeFileSync(path, text);
      await expect(uninstall()).rejects.toThrow("may hold opencodex entries again");
      expect({ text: readFileSync(path, "utf8"), records: store.readRecordsStrict(), pending: store.listPendingOperations().length }).toEqual({ text, records: {}, pending: 1 });
    }
    writeFileSync(path, OWN_FILE.json);
    expect(await uninstall()).toEqual({ attempted: 0, changed: 0 });
    expect(store.listPendingOperations()).toEqual([]);
  });

  test("after the record was dropped, and the block is in another file OpenCode reads: the same", async () => {
    const { path, ours } = await interrupt(true);
    const other = join(dirname(path), "config.json");
    writeFileSync(other, ours);
    await expect(uninstall()).rejects.toThrow(other);
    expect({ text: readFileSync(other, "utf8"), pending: store.listPendingOperations().length }).toEqual({ text: ours, pending: 1 });
    rmSync(other);
    expect(await uninstall()).toEqual({ attempted: 0, changed: 0 });
    expect(store.listPendingOperations()).toEqual([]);
  });

  test("after the record was dropped, and the block is in the file it was for, which DSH left since: the same", async () => {
    const path = await connect("dsh");
    const ours = readFileSync(path, "utf8");
    const patch = INTEGRATION_CLIENTS.dsh.currentStore!.path({}, home);
    mkdirSync(dirname(patch), { recursive: true });
    renameSync(path, path + ".imported");
    writeFileSync(patch, "[]\n");
    const priorRecord = store.readRecordsStrict().dsh!;
    expect(await disableIntegrationCoordinated(input("dsh"))).toMatchObject({ ok: true, changed: true });
    const entry = takeRowBack("dsh");
    expect([entry.configPath, priorRecord.configPath]).toEqual([patch, path]);
    store.beginPendingOperation({ entry, before: "[]\n", nextText: "[]\n", record: null, priorRecord });
    writeFileSync(path, ours);
    await expect(uninstall()).rejects.toThrow(path);
    expect(store.listPendingOperations().length).toBe(1);
    rmSync(path);
    expect(await uninstall()).toEqual({ attempted: 0, changed: 0 });
    expect(store.listPendingOperations()).toEqual([]);
  });

  test("Cline: neither file is written, and an edited one is left to the person", async () => {
    const path = await connect("cline");
    const files = [path, join(dirname(path), "models.json")];
    for (const file of files) writeFileSync(file, OWN_FILE.json);
    const priorRecord = store.readRecordsStrict().cline!;
    expect(await disableIntegrationCoordinated(input("cline"))).toMatchObject({ ok: true, changed: true });
    const entry = takeRowBack("cline");
    store.putRecord(priorRecord);
    const io = createClineIO(store.io(), path, store);
    const read = io.readText(path);
    if (read.kind !== "text") throw new Error("fixture pair is missing");
    io.beginTransaction!({ entry, before: read.text, nextText: read.text, record: null, priorRecord });
    writeFileSync(files[1]!, OWN_FILE.json.replace("[1, 2]", "[3]"));
    await expect(uninstall()).rejects.toThrow("integration cleanup refused for cline");
    expect(readFileSync(files[1]!, "utf8")).toContain("[3]");
    writeFileSync(files[1]!, OWN_FILE.json);
    const before = files.map(fileState);
    expect(await recover()).toEqual([]);
    expect({ files: files.map(fileState), record: store.readRecordsStrict().cline }).toEqual({ files: before, record: priorRecord });
  });
});

describe("an entry that comes back while its ownership is given up", () => {
  /** "change" runs after everything was looked at, when the pending file is written. */
  const disableDuring = (clientId: IntegrationClientId, change: () => void) => {
    const base = store.io();
    const pending = (path: string) => path.startsWith(store.root) && path.includes("pending");
    return disableIntegration({
      ...input(clientId),
      store: { ...store, beginPendingOperation: transaction => { store.beginPendingOperation(transaction); change(); } },
      io: { ...base, writeText: (path, ...rest) => { base.writeText(path, ...rest); if (clientId === "cline" && pending(path)) change(); } },
    });
  };
  const refusesDuring = (clientId: IntegrationClientId, change: () => void) => {
    const record = store.readRecordsStrict()[clientId]!;
    let ran = 0;
    const refused = disableDuring(clientId, () => { ran++; change(); });
    expect({ ran, refused }).toMatchObject({ ran: 1, refused: { ok: false, reason: "conflict", state: "conflict" } });
    expect({ record: store.readRecordsStrict()[clientId], pending: store.listPendingOperations(), rows: store.listOperations(clientId).map(row => row.kind) })
      .toEqual({ record, pending: [], rows: ["apply"] });
  };

  test.each(["opencode", "pi", "cline"] as const)("%s: in its own file", async clientId => {
    const path = await connect(clientId);
    const files = [path, ...secondFileOf(clientId, path)];
    const ours = files.map(file => readFileSync(file, "utf8"));
    for (const file of files) writeFileSync(file, OWN_FILE.json);
    refusesDuring(clientId, () => files.forEach((file, index) => writeFileSync(file, ours[index]!)));
    expect(files.map(file => readFileSync(file, "utf8"))).toEqual(ours);
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect(files.filter(file => existsSync(file) && readFileSync(file, "utf8").includes("opencodex"))).toEqual([]);
  });

  test("Hermes: a YAML value of the person that contains itself is looked at once", async () => {
    const path = await connect("hermes");
    const ours = readFileSync(path, "utf8");
    const cyclic = "mine: &mine\n  again: *mine\n";
    expect(() => JSON.stringify(Bun.YAML.parse(cyclic))).toThrow();
    writeFileSync(path, cyclic + renamed(ours));
    await expect(uninstall()).rejects.toThrow("http://127.0.0.1:10100/v1");
    writeFileSync(path, cyclic);
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect(readFileSync(path, "utf8")).toBe(cyclic);
  });

  test("OpenCode: under another name", async () => {
    const path = await connect("opencode");
    const ours = readFileSync(path, "utf8");
    writeFileSync(path, OWN_FILE.json);
    refusesDuring("opencode", () => writeFileSync(path, renamed(ours)));
    await expect(uninstall()).rejects.toThrow("http://127.0.0.1:10100/v1");
    // An entry of the person's own that leads elsewhere is no reason to stay.
    writeFileSync(path, renamed(ours).replaceAll("127.0.0.1:10100", "gateway.example.test"));
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
  });

  test("OpenCode: in another file it reads", async () => {
    const path = await connect("opencode");
    const ours = readFileSync(path, "utf8");
    const other = join(dirname(path), "config.json");
    writeFileSync(path, OWN_FILE.json);
    refusesDuring("opencode", () => writeFileSync(other, ours));
    await expect(uninstall()).rejects.toThrow(other);
  });

  test("Cline: nothing came back, and the ownership goes", async () => {
    const path = await connect("cline");
    for (const file of [path, ...secondFileOf("cline", path)]) writeFileSync(file, OWN_FILE.json);
    expect(disableDuring("cline", () => {})).toMatchObject({ ok: true, changed: true });
    expect(store.readRecordsStrict()).toEqual({});
  });
});

describe("a record for a file the client does not use any more", () => {
  test("Kilo: the file was deleted and Kilo would create another one", async () => {
    const path = kiloCandidatePath(kiloHomeDir({}, home), "opencode.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, OWN_FILE.json);
    expect((await applyIntegrationCoordinated(input("kilo"))).ok).toBe(true);
    expect(store.readRecordsStrict().kilo?.configPath).toBe(path);
    rmSync(path);
    expect(pathOf("kilo")).not.toBe(path);
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect({ records: store.readRecordsStrict(), files: readdirSync(dirname(path)) }).toEqual({ records: {}, files: [] });
  });

  test("DSH: it imported settings.yaml into its profile, with or without our entry", async () => {
    const path = await connect("dsh");
    const patch = INTEGRATION_CLIENTS.dsh.currentStore!.path({}, home);
    mkdirSync(dirname(patch), { recursive: true });
    renameSync(path, path + ".imported");
    const { opencodex } = (Bun.YAML.parse(readFileSync(path + ".imported", "utf8")) as Record<string, { providers: Record<string, unknown> }>)["llm-pi-ai"]!.providers;
    writeFileSync(patch, JSON.stringify([{ id: "llm-pi-ai", config: { providers: { opencodex } } }]));
    const record = store.readRecordsStrict().dsh;
    await expect(uninstall()).rejects.toThrow("integration cleanup refused for dsh");
    expect(store.readRecordsStrict().dsh).toEqual(record!);
    writeFileSync(patch, "[]\n");
    const before = fileState(patch);
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect({ patch: fileState(patch), records: store.readRecordsStrict() }).toEqual({ patch: before, records: {} });
  });

  test("a record of another home still says nothing about this one", async () => {
    const path = await connect("opencode");
    const elsewhere = join(root, "elsewhere", "opencode");
    mkdirSync(elsewhere, { recursive: true });
    store.putRecord({ ...store.readRecordsStrict().opencode!, configPath: join(elsewhere, "opencode.json") });
    writeFileSync(path, OWN_FILE.json);
    await expect(uninstall()).rejects.toThrow(elsewhere);
    expect(store.readRecordsStrict().opencode?.configPath).toStartWith(elsewhere);
  });
});

describe("an entry that could still be there keeps the ownership", () => {
  const refuses = async (clientId: IntegrationClientId, message: string) => {
    const record = store.readRecordsStrict()[clientId];
    expect(record).toBeDefined();
    await expect(uninstall()).rejects.toThrow(message);
    expect(store.readRecordsStrict()[clientId]).toEqual(record!);
  };

  test.each(["opencode", "pi"] as const)("%s: an edited entry", async clientId => {
    const path = await connect(clientId);
    const edited = readFileSync(path, "utf8").replaceAll("127.0.0.1:10100", "127.0.0.1:20200");
    writeFileSync(path, edited);
    await refuses(clientId, "changed after opencodex wrote it");
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  test.each([["displayName", "My model"], ["model", "openai/other"]] as const)("Droid: a row whose %s was edited", async (field, value) => {
    const path = await connect("droid");
    const settings = JSON.parse(readFileSync(path, "utf8")) as { customModels: Record<string, unknown>[] };
    settings.customModels.forEach(row => { row[field] = value; });
    writeFileSync(path, JSON.stringify(settings, null, 2));
    const edited = readFileSync(path, "utf8");
    await refuses("droid", "http://127.0.0.1:10100/v1");
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  test("Kimi Code: the provider is gone and a model is left", async () => {
    const path = await connect("kimi");
    const text = readFileSync(path, "utf8");
    const left = text.slice(text.indexOf("[models."));
    expect(left).toContain("opencodex");
    expect(left).not.toContain("[providers.");
    writeFileSync(path, left);
    await refuses("kimi", "changed after opencodex wrote it");
    expect(readFileSync(path, "utf8")).toBe(left);
  });

  test("Cline: only one of the two files was cleaned", async () => {
    const path = await connect("cline");
    writeFileSync(path, OWN_FILE.json);
    await refuses("cline", "integration cleanup refused for cline");
  });

  test("OpenCode: a value sits where our section would be", async () => {
    writeFileSync(await connect("opencode"), '{ "provider": ["mine"] }\n');
    await refuses("opencode", "nothing can be removed safely");
  });

  test("OpenCode: a file that cannot be read as JSON", async () => {
    writeFileSync(await connect("opencode"), "{ broken");
    await refuses("opencode", "could not be parsed");
  });

  test("a client directory that is away, because the entry comes back with it", async () => {
    const path = await connect("opencode");
    const away = join(root, "away");
    renameSync(dirname(path), away);
    await refuses("opencode", path);
    renameSync(away, dirname(path));
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect(existsSync(path) ? readFileSync(path, "utf8") : "").not.toContain("opencodex");
  });

  test.each([["kilo", "opencode.json"], ["opencode", "opencode.jsonc"], ["opencode", "config.json"]] as const)(
    "%s: the entry was moved into %s, which the client reads too", async (clientId, name) => {
      const path = await connect(clientId);
      const other = join(dirname(path), name);
      expect(other).not.toBe(path);
      writeFileSync(other, readFileSync(path, "utf8"));
      writeFileSync(path, OWN_FILE.json);
      await refuses(clientId, other);
      expect(previewIntegration(input(clientId), { operation: "disable" })).toMatchObject({ canApply: false, refusalReason: "conflict" });
      // Nobody can tell what a file holds that cannot be read.
      writeFileSync(other, "{ broken");
      await refuses(clientId, other);
      writeFileSync(other, "// mine\n{ \"mine\": 1, }\n");
      expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
      expect(readFileSync(other, "utf8")).toBe("// mine\n{ \"mine\": 1, }\n");
    });
});
