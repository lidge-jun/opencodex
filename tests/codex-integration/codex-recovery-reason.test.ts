/** Every reason Codex can be recovering, as a code with its details beside the English text. Each from the record a dead process leaves. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeRecoveryReason, type NativeRecovery } from "../../src/integrations/native-recovery";
import { findDeadPid } from "../helpers/dead-pid";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);

const AT = "2026-12-28T16:44:09.940Z";
let root: string;
let codex: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-recovery-reason-")));
  codex = join(root, "codex");
  mkdirSync(codex);
  mkdirSync(join(root, "ocx"));
  writeFileSync(join(codex, "config.toml"), 'model = "mine"\n');
});
afterEach(() => { removeTreeWithRetry(root); });

/** What GET /api/native-integrations says about Codex. */
function status(): { unifiedState: string; recoveryReason?: string; recovery?: NativeRecovery } {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { handleManagementAPI } = require("./src/server/management-api");
    const url = new URL("http://127.0.0.1:10100/api/native-integrations");
    const response = await handleManagementAPI(new Request(url, { headers: { Host: url.host } }), url,
      { port: 10100, hostname: "127.0.0.1", defaultProvider: "a", providers: {}, clientIntegrations: { codex: false } });
    const { clients } = await response.json();
    console.log(JSON.stringify(clients.find(client => client.clientId === "codex")));
    process.exit(0);
  `], { cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: codex, CODEX_SQLITE_HOME: codex, OPENCODEX_HOME: join(root, "ocx") } });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
}

const connect = (config: object) => ({ version: 1, kind: "connect", at: AT, config: { before: "x", next: null, identity: null, landed: false, ...config },
  profile: { before: null, next: null }, journal: { before: null, snapshot: null, final: null } });
const restore = (progress: object) => ({ version: 1, opId: "op", at: AT, began: null, profileBefore: null, configTouched: false, configDone: false,
  catalogPath: null, providerTable: null, ...progress });

test.each<[NativeRecovery["code"], "change" | "restore", object | null]>([
  ["codex-connect", "change", connect({})],
  ["codex-connect-unclear", "change", connect({ next: "y", identity: "1:1:1:1" })],
  ["codex-set-aside", "change", { version: 1, kind: "set-aside", at: AT, journal: null, backup: "backup" }],
  ["codex-change-unreadable", "change", null],
  ["codex-restore-unwritten", "restore", restore({})],
  ["codex-restore-unclear", "restore", restore({ configTouched: true })],
  ["codex-restore-leftovers", "restore", restore({ configTouched: true, configDone: true })],
  ["codex-restore-unreadable", "restore", null],
])("%s", (code, kind, record) => {
  const path = join(codex, `opencodex-${kind}.json`);
  writeFileSync(path, record === null ? "{ damaged" : JSON.stringify({ ...record, holder: { pid: findDeadPid() } }));
  const { unifiedState, recovery, recoveryReason } = status();
  expect(unifiedState).toBe("recovering");
  expect(recovery).toEqual(record === null ? { code, path } : code === "codex-set-aside" ? { code } : { code, at: AT });
  expect(recoveryReason).toBe(nativeRecoveryReason(recovery!));
});

test("without a record there is neither", () => {
  const row = status();
  expect(row.unifiedState).toBe("off");
  expect(row).not.toHaveProperty("recovery");
  expect(row).not.toHaveProperty("recoveryReason");
});
