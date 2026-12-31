import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoleHistoryPoint } from "../../src/codex/role-history-points";
import { handleAgentCommand } from "../../src/cli/agent";
import { ROLE_HISTORY_MAX_BYTES } from "../../src/codex/role-model-history";
import { markSiblingStart, resetSiblingStartForTests } from "../../src/codex/sibling-start";
import { createIntegrationStateStore } from "../../src/integrations/store";
import { handleManagementAPI } from "../../src/server/management-api";
import type { RoleRestorePlan } from "../../src/server/management/codex-role-restore";
import { setIntegrationMutationFlightTestHooks, setIntegrationPathTestHooks } from "../../src/server/management/integration-routes";
import { loadExportModels, resetExportSnapshotForTests } from "../../src/server/management/model-rows";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { STORE_BUDGET_MS } from "../helpers/test-budget";

// Every save and restore durably rewrites a role file, omo.jsonc and the history.
setDefaultTimeout(STORE_BUDGET_MS);

const saved = { CODEX_HOME: process.env.CODEX_HOME, OPENCODEX_HOME: process.env.OPENCODEX_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const config = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "a",
  providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "fixture", liveModels: false, models: ["m1"] } },
} as unknown as OcxConfig;
const HISTORY = "/api/codex-agent-roles/history";
const EXPLORER = '# mine\nmodel = "a/one"\nmodel_reasoning_effort = "high"\ndeveloper_instructions = """\nmodel = "prose"\n"""\n';
const LIBRARIAN = 'name = "librarian"\ndeveloper_instructions = "No pin."\n';
const OMO = `${JSON.stringify({ theme: "dark", "[codex]": { agents: { explorer: { model: "a/one", reasoning: "high" } } } }, null, 2)}\n`;
let root: string, codexHome: string, userHome: string, omoPath: string, historyPath: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-omo-restore-")));
  codexHome = join(root, "codex");
  userHome = join(root, "home");
  omoPath = join(userHome, ".omo", "omo.jsonc");
  historyPath = join(root, "ocx", "integrations", "codex-agent-roles.jsonl");
  mkdirSync(join(codexHome, "agents"), { recursive: true });
  mkdirSync(join(userHome, ".omo", "agent"), { recursive: true });
  mkdirSync(join(root, "ocx", "integrations"), { recursive: true });
  const plugin = join(codexHome, "plugins", "cache", "sisyphuslabs", "omo", "5.1.1");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "lazycodex-install.json"), "{}");
  writeFileSync(join(codexHome, "config.toml"), '[plugins."omo@sisyphuslabs"]\nenabled = true\n');
  writeFileSync(rolePath("explorer"), EXPLORER);
  writeFileSync(rolePath("librarian"), LIBRARIAN);
  writeFileSync(omoPath, OMO);
  process.env.CODEX_HOME = codexHome;
  process.env.OPENCODEX_HOME = join(root, "ocx");
  process.env.HOME = process.env.USERPROFILE = userHome;
});

afterEach(() => {
  resetSiblingStartForTests();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeTreeWithRetry(root);
});

const rolePath = (role: string) => join(codexHome, "agents", `${role}.toml`);
const files = () => ({ explorer: readFileSync(rolePath("explorer"), "utf8"), librarian: readFileSync(rolePath("librarian"), "utf8"), omo: readFileSync(omoPath, "utf8") });
const ORIGINAL = { explorer: EXPLORER, librarian: LIBRARIAN, omo: OMO };

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const request = new ManagementRequest(`http://127.0.0.1:10100${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  const response = await handleManagementAPI(request, new URL(request.url), config, { saveConfigPreservingClaudeCode: () => {}, createManagementConvergeCodex: catalogConvergenceFactory() });
  if (!response) throw new Error(`${method} ${path} was not handled`);
  return { status: response.status, body: await response.json() as T };
}

async function save(role: string, body: Record<string, unknown>): Promise<string> {
  const written = await call<{ batch: string }>("PUT", `/api/codex-agent-roles/${role}`, body);
  expect(written.status).toBe(200);
  return written.body.batch;
}

const points = async () => (await call<{ points: RoleHistoryPoint[] }>("GET", HISTORY)).body.points;
const preview = (batch: string) => call<RoleRestorePlan & { code?: string }>("POST", `${HISTORY}/restore/preview`, { batch });
const restore = (batch: string, planFingerprint: string) =>
  call<{ batch: string; code?: string; rolledBack?: boolean; plan: RoleRestorePlan }>("POST", `${HISTORY}/restore`, { batch, planFingerprint });
const remove = (batch: string) => call("DELETE", `${HISTORY}?batch=${batch}`);

async function threeSaves(): Promise<[string, string, string]> {
  return [
    await save("explorer", { model: "a/two", effort: "low" }),
    await save("librarian", { model: "a/three", effort: "medium" }),
    await save("explorer", { model: "a/four", effort: "medium" }),
  ];
}

describe("omo (Codex / LazyCodex) role restore points", () => {
  test("a TOML-only write never acquires ownership of an unchanged mirror, even on undo", async () => {
    const mirror = OMO.replace("a/one", "a/two");
    writeFileSync(omoPath, mirror);
    const batch = await save("explorer", { model: "a/two" });
    const plan = (await preview(batch)).body;
    expect(plan.omoJsonc.status).toBe("unchanged");
    const restored = await restore(batch, plan.fingerprint);
    expect(restored.status).toBe(200);
    expect(files().omo).toBe(mirror);
    expect(files().explorer).toBe(EXPLORER);
    writeFileSync(omoPath, OMO);
    expect((await preview(restored.body.batch!)).body.omoJsonc.status).toBe("unchanged");
  });

  test("restoring to a point undoes it and every later change in all files, and can itself be undone", async () => {
    const [first, second, third] = await threeSaves();
    const latest = files();
    expect((await points()).map(({ batch, deletable }) => [batch, deletable])).toEqual([[third, false], [second, true], [first, true]]);
    expect((await points())[0]).toMatchObject({ mirrorChanged: true });

    const plan = await preview(first);
    expect(plan.body).toMatchObject({ canApply: true, drift: false, omoJsonc: { path: omoPath, status: "change" } });
    expect(plan.body.roles.map(({ role, path, status, target }) => ({ role, path, status, target }))).toEqual([
      { role: "explorer", path: rolePath("explorer"), status: "change", target: { model: "a/one", effort: "high" } },
      { role: "librarian", path: rolePath("librarian"), status: "change", target: { model: null, effort: null } },
    ]);
    expect(files()).toEqual(latest);

    const restored = await restore(first, plan.body.fingerprint);
    expect(restored.status).toBe(200);
    expect(files()).toEqual(ORIGINAL);

    const [newest] = await points();
    expect(newest).toMatchObject({ batch: restored.body.batch, restores: first });
    await restore(newest!.batch, (await preview(newest!.batch)).body.fingerprint);
    expect(files()).toEqual(latest);
  });

  test("a middle point restores the state between two saves", async () => {
    await save("explorer", { model: "a/two" });
    const between = files();
    const second = await save("librarian", { model: "a/three" });
    await save("explorer", { model: "a/four" });
    expect((await restore(second, (await preview(second)).body.fingerprint)).status).toBe(200);
    expect(files()).toEqual(between);
  });

  test("a deleted middle point cannot be used, and an older restore still puts its role back", async () => {
    const [first, second, third] = await threeSaves();
    expect(await remove(third)).toMatchObject({ status: 409, body: { code: "role_history_newest_protected" } });
    const retiredAt = (await points()).find(point => point.batch === second)!.at;
    expect(await remove(second)).toEqual({ status: 200, body: { ok: true, batch: second } });
    expect((await call("GET", HISTORY)).body.retiredAt).toEqual([retiredAt]);
    expect(await remove(second)).toMatchObject({ status: 404, body: { code: "role_history_not_found" } });
    expect((await points()).map(point => point.batch)).toEqual([third, first]);
    const listed = await call<{ history: { batch: string }[] }>("GET", "/api/codex-agent-roles");
    expect(new Set(listed.body.history.map(change => change.batch))).toEqual(new Set([third, first]));

    expect((await preview(second)).status).toBe(404);
    expect(await call("PUT", "/api/codex-agent-roles/librarian", { effort: null, restores: second })).toMatchObject({ status: 409, body: { code: "restore_not_in_history" } });
    expect(await call("PUT", "/api/codex-agent-roles/librarian", { model: "a/new", batch: second })).toMatchObject({ status: 409, body: { code: "batch_closed" } });

    expect((await restore(first, (await preview(first)).body.fingerprint)).status).toBe(200);
    expect(files()).toEqual(ORIGINAL);
  });

  const wideRow = (batch: string, width: number, role = "planner") => `${JSON.stringify({ at: "2026-10-24T00:00:00.000Z", batch, n: 1, role, codexHome, before: { model: "old", effort: null }, after: { model: "w".repeat(width), effort: null } })}\n`;

  test("a trim keeps a deleted point's rows for the older points it keeps", async () => {
    let older = "";
    for (let index = 0; older.length < ROLE_HISTORY_MAX_BYTES - 6_000; index++) older += wideRow(`old-${index}`, 2_000);
    writeFileSync(historyPath, older);
    const [first, second] = await threeSaves();
    expect((await remove(second)).status).toBe(200);
    const full = statSync(historyPath).size;
    let next = 0;
    while (statSync(historyPath).size >= full && next < 40) await save("explorer", { model: `a/next-${next++}` });
    expect(statSync(historyPath).size).toBeLessThan(full);
    expect((await points()).map(point => point.batch)).not.toContain(second);
    expect((await restore(first, (await preview(first)).body.fingerprint)).status).toBe(200);
    expect(files()).toEqual(ORIGINAL);
  }, 60_000);

  test.each(["trim", "torn line"] as const)("a point older than changes lost to a %s is listed as incomplete and refused, not restored in part", async cause => {
    const first = await save("explorer", { model: "a/two" });
    if (cause === "torn line") {
      fs.appendFileSync(historyPath, '{"at":"interrupted\n');
      await save("librarian", { model: "a/three" });
    } else {
      // A kept Restore names its source, so the trim keeps both and drops what lies between them.
      let between = "";
      for (let index = 0; between.length < ROLE_HISTORY_MAX_BYTES; index++) between += wideRow(`between-${index}`, 60_000, "librarian");
      fs.appendFileSync(historyPath, between.slice(0, between.lastIndexOf("{")));
      await save("explorer", { model: "a/one", effort: "high", restores: first });
    }
    const before = files();
    const listed = await points();
    expect(listed.find(point => point.batch === first)).toMatchObject({ incomplete: true, deletable: true });
    expect(listed[0]).not.toHaveProperty("incomplete");
    expect(await preview(first)).toMatchObject({ status: 409, body: { code: "role_restore_incomplete" } });
    expect(await restore(first, "0".repeat(16))).toMatchObject({ status: 409, body: { code: "role_restore_incomplete" } });
    expect(files()).toEqual(before);
    expect((await remove(first)).status).toBe(200);
  });

  test("a restore chain that cannot fit leaves the source history and files intact", async () => {
    const source = await save("explorer", { model: "a/two" });
    const row = JSON.parse(readFileSync(historyPath, "utf8").trim());
    const last = JSON.stringify({ ...row, restores: "base" });
    const base = { ...row, batch: "base", padding: "" };
    base.padding = "a".repeat(ROLE_HISTORY_MAX_BYTES - Buffer.byteLength(JSON.stringify(base) + last) - 2);
    const history = JSON.stringify(base) + "\n" + last + "\n";
    writeFileSync(historyPath, history);
    const before = files();
    const result = await restore(source, (await preview(source)).body.fingerprint);
    expect(result).toMatchObject({ status: 500, body: { rolledBack: true } });
    expect(files()).toEqual(before);
    expect(readFileSync(historyPath, "utf8")).toBe(history);
  });

  function dropOmoBefore(): void {
    const rows = readFileSync(historyPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
    writeFileSync(historyPath, rows.map(({ omoBefore: _omoBefore, ...row }) => `${JSON.stringify(row)}\n`).join(""));
  }

  test("a point an older release recorded restores omo.jsonc where opencodex's value still stands", async () => {
    const first = await save("explorer", { model: "a/two", effort: "low" });
    dropOmoBefore();
    expect((await restore(first, (await preview(first)).body.fingerprint)).status).toBe(200);
    expect(files()).toEqual(ORIGINAL);
  });

  test("a point an older release recorded leaves an omo.jsonc value opencodex did not write", async () => {
    const first = await save("explorer", { model: "a/two" });
    dropOmoBefore();
    const theirs = OMO.replace("a/one", "b/theirs");
    writeFileSync(omoPath, theirs);
    expect((await restore(first, (await preview(first)).body.fingerprint)).status).toBe(200);
    expect(files()).toEqual({ ...ORIGINAL, omo: theirs });
  });

  test.each([true, false])("mirror drift follows the last changed key across skipped writes (legacy %s)", async legacy => {
    const first = await save("explorer", { model: "a/two" });
    if (legacy) dropOmoBefore();
    const mirror = files().omo;
    writeFileSync(omoPath, "[]");
    await save("explorer", { model: "a/three" });
    writeFileSync(omoPath, mirror);
    const plan = (await preview(first)).body;
    expect(plan.drift).toBe(false);
    expect(plan.roles[0]!.omo?.target.model).toBe("a/one");
    writeFileSync(omoPath, mirror.replace("a/two", "a/three"));
    const outside = (await preview(first)).body;
    if (legacy) expect(outside.roles[0]!.omo).toBeUndefined();
    else expect(outside.drift).toBe(true);
  });

  test("a save that only changes omo.jsonc is recorded and restorable", async () => {
    const drifted = OMO.replace("a/one", "b/other");
    writeFileSync(omoPath, drifted);
    const batch = await save("explorer", { model: "a/one" });
    expect(files()).toEqual(ORIGINAL);
    expect((await restore(batch, (await preview(batch)).body.fingerprint)).status).toBe(200);
    expect(files()).toEqual({ ...ORIGINAL, omo: drifted });
  });

  test("an outside edit shows as drift, and a plan made before it is refused with the new plan", async () => {
    const first = await save("explorer", { model: "a/two" });
    const stale = (await preview(first)).body;
    expect(stale.drift).toBe(false);
    writeFileSync(rolePath("explorer"), EXPLORER.replace("a/one", "b/outside"));
    const before = files();
    const refused = await restore(first, stale.fingerprint);
    expect(refused).toMatchObject({ status: 409, body: { code: "role_restore_stale", plan: { drift: true } } });
    expect(files()).toEqual(before);
    expect((await restore(first, refused.body.plan.fingerprint)).status).toBe(200);
    expect(files()).toEqual(ORIGINAL);
  });

  test("a role that cannot be edited blocks every file, and a role whose file is gone is skipped", async () => {
    const [first] = await threeSaves();
    writeFileSync(rolePath("librarian"), 'model = "broken\\q"\n');
    const before = files();
    const blocked = (await preview(first)).body;
    expect(blocked.canApply).toBe(false);
    expect(blocked.roles.find(entry => entry.role === "librarian")).toMatchObject({ status: "blocked", code: "invalid_role_file" });
    expect(await restore(first, blocked.fingerprint)).toMatchObject({ status: 409, body: { code: "role_restore_blocked" } });
    expect(files()).toEqual(before);

    rmSync(rolePath("librarian"));
    const plan = (await preview(first)).body;
    expect(plan.roles.find(entry => entry.role === "librarian")).toMatchObject({ status: "missing" });
    expect((await restore(first, plan.fingerprint)).status).toBe(200);
    expect(readFileSync(rolePath("explorer"), "utf8")).toBe(EXPLORER);
    expect(existsSync(rolePath("librarian"))).toBe(false);
  });

  test.each([false, true])("a restore that cannot be recorded puts every file back (outside edit meanwhile=%s)", async outsideEdit => {
    const [first] = await threeSaves();
    const before = files();
    const history = readFileSync(historyPath, "utf8");
    const { fingerprint } = (await preview(first)).body;
    const nativeAppend = fs.appendFileSync;
    let whenRecording: ReturnType<typeof files> | undefined;
    const append = spyOn(fs, "appendFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, ...rest: [string]) => {
      if (path !== historyPath) return nativeAppend(path, ...rest);
      whenRecording = files();
      if (outsideEdit) writeFileSync(rolePath("librarian"), "# theirs\n");
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }) as typeof fs.appendFileSync);
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await restore(first, fingerprint);
      expect(whenRecording).toEqual(ORIGINAL);
      expect(failed).toMatchObject({ status: 500, body: { code: "write_failed", rolledBack: !outsideEdit } });
      expect(JSON.stringify(failed.body)).not.toContain("ocx-omo-restore-");
    } finally {
      append.mockRestore();
      error.mockRestore();
    }
    expect(files()).toEqual(outsideEdit ? { ...before, librarian: "# theirs\n" } : before);
    expect(readFileSync(historyPath, "utf8")).toBe(history);
  });

  test("omo.jsonc with comments stays as it is while the role files are restored, and the plan says so", async () => {
    const [first] = await threeSaves();
    const commented = files().omo.replace('"model": "a/three"', '"model": /* mine */ "a/three"');
    writeFileSync(omoPath, commented);
    const plan = (await preview(first)).body;
    expect(plan.omoJsonc.status).toBe("invalid");
    expect((await restore(first, plan.fingerprint)).status).toBe(200);
    expect(files()).toEqual({ ...ORIGINAL, omo: commented });
  });

  test("a comment in omo.jsonc survives a restore of its values", async () => {
    const [first] = await threeSaves();
    const commented = files().omo.replace("{", "{ // mine");
    writeFileSync(omoPath, commented);
    const plan = (await preview(first)).body;
    expect(plan.omoJsonc.status).toBe("change");
    expect((await restore(first, plan.fingerprint)).status).toBe(200);
    expect(files()).toEqual({ ...ORIGINAL, omo: ORIGINAL.omo.replace("{", "{ // mine") });
  });

  test("the CLI previews by default, asks again before replacing an outside edit, and needs --yes to remove", async () => {
    const [first, second] = await threeSaves();
    writeFileSync(rolePath("librarian"), files().librarian.replace("a/three", "b/outside"));
    const before = files();
    const out = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new ManagementRequest(input, init);
      return (await handleManagementAPI(request, new URL(request.url), config))!;
    }) as typeof fetch;
    const history = (...args: string[]) => handleAgentCommand(["roles", "history", ...args], { baseUrl: "http://127.0.0.1:10100", fetchImpl });
    try {
      expect(await history("restore", first)).toBe(0);
      expect(out.mock.calls.flat().join("\n")).toContain("omo.jsonc (explorer): a/four (medium) -> a/one");
      expect(out.mock.calls.flat().join("\n")).toContain("librarian: b/outside (medium) -> (no model pin) [change, changed outside opencodex]");
      expect(await history("restore", first, "--yes")).toBe(5);
      expect(await history("remove", second)).toBe(2);
      expect(files()).toEqual(before);
      expect(await points()).toHaveLength(3);
      expect(await history("remove", second, "--yes")).toBe(0);
      expect(await history("restore", first, "--yes", "--confirm-drift")).toBe(0);
    } finally {
      out.mockRestore();
      error.mockRestore();
    }
    expect(files()).toEqual(ORIGINAL);
  });

  test("another Codex home, an install without LazyCodex and a sibling proxy change nothing", async () => {
    const [first, second] = await threeSaves();
    const { fingerprint } = (await preview(first)).body;
    const before = files();
    const history = readFileSync(historyPath, "utf8");
    const mutations = () => Promise.all([remove(second), preview(first), restore(first, fingerprint)]);

    markSiblingStart(10100);
    expect((await mutations()).map(result => [result.status, result.body.code])).toEqual(Array(3).fill([409, "sibling_instance"]));
    expect((await points())).toHaveLength(3);
    resetSiblingStartForTests();

    writeFileSync(join(codexHome, "config.toml"), "");
    expect((await mutations()).map(result => [result.status, result.body.code])).toEqual(Array(3).fill([409, "lazycodex_not_detected"]));
    expect((await call("GET", HISTORY)).body).toMatchObject({ lazycodex: { detected: false }, omoJsonc: null, points: [] });
    writeFileSync(join(codexHome, "config.toml"), '[plugins."omo@sisyphuslabs"]\nenabled = true\n');

    const other = join(root, "codex-b");
    fs.cpSync(codexHome, other, { recursive: true });
    process.env.CODEX_HOME = other;
    expect(await points()).toEqual([]);
    expect((await mutations()).map(result => [result.status, result.body.code])).toEqual(Array(3).fill([404, "role_history_not_found"]));

    expect(files()).toEqual(before);
    expect(readFileSync(historyPath, "utf8")).toBe(history);
  });

  test("malformed requests and an unreadable history are refused before any write", async () => {
    const first = await save("explorer", { model: "a/two" });
    const before = files();
    expect(await call("DELETE", HISTORY)).toMatchObject({ status: 400, body: { code: "invalid_batch" } });
    expect(await preview("../escape")).toMatchObject({ status: 400, body: { code: "invalid_batch" } });
    expect(await call("POST", `${HISTORY}/restore`, { batch: first })).toMatchObject({ status: 400, body: { code: "invalid_plan_fingerprint" } });
    rmSync(historyPath);
    mkdirSync(historyPath);
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await call("GET", HISTORY)).body).toMatchObject({ points: [], historyUnavailable: true });
      for (const refused of [await remove(first), await preview(first), await restore(first, "0".repeat(16))]) {
        expect(refused).toMatchObject({ status: 503, body: { code: "role_history_unavailable" } });
      }
    } finally {
      error.mockRestore();
    }
    expect(files()).toEqual(before);
  });
});

test("omo's models.json restores to an older journal row, and only an older row can be deleted", async () => {
  const modelsPath = join(userHome, ".omo", "agent", "models.json");
  const original = '{\n  "providers": {\n    "mine": { "baseUrl": "https://mine.example/v1" }\n  }\n}\n';
  writeFileSync(modelsPath, original);
  setIntegrationMutationFlightTestHooks({ store: createIntegrationStateStore(join(root, "ocx", "integrations")) });
  setIntegrationPathTestHooks({ env: {}, home: userHome });
  try {
    resetExportSnapshotForTests();
    await loadExportModels(config, []);
    const toggle = async (enabled: boolean) => (await call<{ opId: string }>("PUT", "/api/client-integrations/omo", { enabled })).body.opId;
    const applied = await toggle(true);
    const details = async () => (await call<{ operations: { omoChanges?: { fields: string[] } }[] }>("GET", "/api/client-integrations/journal?client=omo")).body.operations;
    expect((await details())[0]?.omoChanges?.fields).toContain("baseUrl");
    expect(JSON.stringify(await details())).not.toContain("mine.example");
    const edited = JSON.parse(readFileSync(modelsPath, "utf8")) as { providers: Record<string, unknown> };
    edited.providers.later = { baseUrl: "https://later.example/v1" };
    writeFileSync(modelsPath, `${JSON.stringify(edited, null, 2)}\n`);
    const disabled = await toggle(false);
    expect((await details())[0]?.omoChanges?.fields).toContain("baseUrl");
    expect((await details())[1]?.omoChanges).toBeUndefined();
    const latest = readFileSync(modelsPath, "utf8");
    expect(latest).toContain("later.example");

    const path = "/api/client-integrations/restore";
    expect((await call("POST", `${path}/preview`, { opId: applied })).body).toMatchObject({ canApply: false, refusalReason: "drift_requires_confirm" });
    const plan = await call<{ canApply: boolean; fingerprint: string }>("POST", `${path}/preview`, { opId: applied, confirmDrift: true });
    expect(plan.body.canApply).toBe(true);
    const restored = await call<{ opId: string }>("POST", path, { opId: applied, confirmDrift: true, operation: "restore", planFingerprint: plan.body.fingerprint });
    expect(restored.status).toBe(200);
    expect(readFileSync(modelsPath, "utf8")).toBe(original);

    const journal = async () => (await call<{ operations: { opId: string }[] }>("GET", "/api/client-integrations/journal?client=omo")).body.operations.map(row => row.opId);
    expect((await details())[1]?.omoChanges?.fields).toContain("baseUrl");
    const [newest] = await journal();
    expect(await call("DELETE", `/api/client-integrations/journal?opId=${newest}`)).toMatchObject({ status: 409, body: { code: "integration_journal_newest_protected" } });
    expect((await call("DELETE", `/api/client-integrations/journal?opId=${disabled}`)).status).toBe(200);
    expect(await journal()).not.toContain(disabled);

    expect((await call("POST", path, { opId: newest })).status).toBe(200);
    expect(readFileSync(modelsPath, "utf8")).toBe(latest);
  } finally {
    setIntegrationMutationFlightTestHooks(null);
    setIntegrationPathTestHooks(null);
  }
});
