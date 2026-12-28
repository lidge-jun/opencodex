/**
 * The integration writer lock between real processes: two writers toggling one client config, several contenders
 * finding the same abandoned lock, and a holder killed inside its critical section.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXPORT_CLIENTS } from "../../src/clients/config-export";
import { parseConfig } from "../../src/integrations/config-io";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "../../src/integrations/registry";
import { createIntegrationStateStore } from "../../src/integrations/store";
import { withIntegrationWriterLock } from "../../src/integrations/writer-lock";
import { ownerScope } from "../../src/lib/process-holder.mjs";
import type { IntegrationLockChildInput, IntegrationLockChildReport } from "../helpers/integration-lock-child";
import { findDeadPid } from "../helpers/dead-pid";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath, repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ocx-writer-lock-")); });
afterEach(() => { removeTreeWithRetry(root); });

function spawnWriter(input: IntegrationLockChildInput) {
  return Bun.spawn([process.execPath, helperPath("integration-lock-child.ts"), JSON.stringify(input)], {
    cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, OPENCODEX_HOME: join(root, "opencodex-home") },
  });
}

async function reportOf(child: ReturnType<typeof spawnWriter>): Promise<IntegrationLockChildReport> {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(`writer process exited ${code}: ${stderr}`);
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as IntegrationLockChildReport;
}

async function waitForAll(paths: string[], children: ReturnType<typeof spawnWriter>[]): Promise<void> {
  while (!paths.every(path => existsSync(path))) {
    // A child that already failed never creates its file; its report carries the reason.
    if (children.some(child => child.exitCode !== null && child.exitCode !== 0)) return;
    await Bun.sleep(2);
  }
}

const CONTENDED: readonly IntegrationClientId[] = [
  "opencode", "hermes", "openclaw", "kimi", "dsh", "mcode", "commandcode", "cline",
];

/** Something the person wrote that every toggle must leave alone, in each client's own format. */
const FOREIGN: Record<"json" | "json5" | "yaml" | "toml", string> = {
  json: '{\n  "user_note": "keep"\n}\n',
  json5: '{\n  "user_note": "keep"\n}\n',
  yaml: "user_note: keep\n",
  toml: 'user_note = "keep"\n',
};

describe("two processes toggling one client config", () => {
  for (const clientId of CONTENDED) {
    test(`${clientId}: every mutation runs alone and nothing is lost`, async () => {
      const home = join(root, "home");
      const storeRoot = join(root, "store", "integrations");
      const spec = INTEGRATION_CLIENTS[clientId];
      const configPath = spec.configPath({}, home);
      mkdirSync(spec.detectDir({}, home), { recursive: true });
      mkdirSync(dirname(configPath), { recursive: true });
      const format = EXPORT_CLIENTS[clientId].format;
      // Cline's pair is validated as a whole, so it starts absent.
      if (clientId !== "cline") writeFileSync(configPath, FOREIGN[format]);

      const iterations = 5;
      const names = ["a", "b"];
      const children = names.map(name => spawnWriter({ mode: "toggle", root, name, clientId, home, storeRoot, iterations }));
      await waitForAll(names.map(name => join(root, `ready-${name}`)), children);
      writeFileSync(join(root, "go"), "");
      const reports = await Promise.all(children.map(reportOf));

      expect(reports.map(row => row.refusals)).toEqual([[], []]);
      expect(reports.map(row => row.overlaps)).toEqual([0, 0]);
      expect(reports.map(row => row.entered)).toEqual([iterations * 2, iterations * 2]);
      // The journal is written by read-modify-write under the same lock: a lost row means two writers overlapped.
      const store = createIntegrationStateStore(storeRoot);
      expect(store.listOperations(clientId)).toHaveLength(reports[0]!.changed + reports[1]!.changed);
      if (clientId !== "cline") {
        expect(parseConfig(readFileSync(configPath, "utf8"), format)).toMatchObject({ user_note: "keep" });
      }
      expect(readdirSync(dirname(configPath)).filter(name => name.includes(".lock"))).toEqual([]);
    }, SPAWN_BUDGET_MS);
  }
});

describe("an abandoned lock between processes", () => {
  test("several contenders recover it and still enter one at a time", async () => {
    const rounds = 12;
    const names = ["a", "b", "c", "d"];
    const children = names.map(name => spawnWriter({ mode: "takeover", root, name, rounds }));
    await waitForAll(names.map(name => join(root, `ready-${name}`)), children);
    const abandoned = JSON.stringify({
      version: 1, token: "00000000-0000-4000-8000-000000000000", pid: findDeadPid(), processStartTime: null,
      pidSpace: ownerScope(),
      ownerScope: "integration:opencode", acquiredAt: "2026-01-01T00:00:00.000Z",
    });
    for (let round = 0; round < rounds; round += 1) {
      writeFileSync(join(root, `config-${round}.json.lock`), `${abandoned}\n`, { mode: 0o600 });
      writeFileSync(join(root, `go-${round}`), "");
      await waitForAll(names.map(name => join(root, `done-${round}-${name}`)), children);
    }
    const reports = await Promise.all(children.map(reportOf));
    expect(reports.map(row => row.overlaps)).toEqual([0, 0, 0, 0]);
    expect(reports.map(row => row.entered)).toEqual([rounds, rounds, rounds, rounds]);
    expect(readdirSync(root).filter(name => name.includes(".lock"))).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("a holder killed inside its critical section does not block the next writer", async () => {
    const configPath = join(root, "config.json");
    const child = spawnWriter({ mode: "crash", root, name: "a", configPath });
    await child.exited;
    expect(existsSync(join(root, "held"))).toBe(true);
    expect(JSON.parse(readFileSync(`${configPath}.lock`, "utf8"))).toMatchObject({ version: 1, pid: child.pid });
    expect(await withIntegrationWriterLock(configPath, "integration:opencode", async () => "recovered")).toBe("recovered");
    expect(readdirSync(root).filter(name => name.includes(".lock"))).toEqual([]);
  }, SPAWN_BUDGET_MS);
});
