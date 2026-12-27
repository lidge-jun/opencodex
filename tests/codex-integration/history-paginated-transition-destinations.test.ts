/**
 * What the paginated-history transition leaves behind, judged by destination.
 *
 * #5321 made the provider-table transition complete on a home Codex has already migrated to
 * paginated history. Completing it is not the property that matters to the operator: a
 * transition that succeeds while quietly moving the conversations a home already had onto
 * Codex's own OpenAI endpoint is worse than the refusal it replaced. Every case below reads
 * the state AFTER the write and resolves, for each conversation the home already had and for
 * the one it will create next, which destination Codex would actually use.
 *
 * Nothing here starts the proxy or any service. The injector runs in a child process against a
 * temporary CODEX_HOME so its module-level path constants bind to the fixture, which is the
 * isolation the neighbouring integration file already uses.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import {
  HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE,
  HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
  HISTORY_RELABEL_STANDS_DOWN,
} from "../../src/codex/history-provider";
import { OCX_ROUTING_MARKER_LINE } from "../../src/codex/injected-marker";
import { standaloneCodexRoutingTarget } from "../../src/codex/inject/routing-target";
import { validHistoryBackupFixture } from "../helpers/codex-history-manifest-fixtures";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const repoRoot = resolveRepoRoot();
setDefaultTimeout(SPAWN_BUDGET_MS);

const PORT = 10100;

/** Derived from the injector's own target builder, so the URL under test is never a literal. */
const PROXY_BASE_URL = standaloneCodexRoutingTarget(PORT, { codexDesktopAuthless: true }).baseUrl;

/**
 * Where a conversation ends up when nothing this project wrote applies to it: Codex's built-in
 * `openai` entry with no root override, or a `model_provider` id whose table is absent. Both are
 * "not this proxy", which is the outcome these cases exist to rule out.
 */
const CODEX_OWN_ENDPOINT = "codex-built-in-openai-endpoint";

/**
 * The resolution Codex performs, applied to the config that was actually written.
 *
 * An `openai`-tagged conversation reads the built-in entry, whose base URL is the root
 * `openai_base_url` when one is present. Any other tag reads its own provider table. Asserting
 * on key presence would have passed for a config that names a provider it never defines.
 */
function destinationOf(config: Record<string, unknown>, modelProvider: string): string {
  if (modelProvider === "openai") {
    const override = config.openai_base_url;
    return typeof override === "string" ? override : CODEX_OWN_ENDPOINT;
  }
  const tables = config.model_providers;
  const table = tables && typeof tables === "object"
    ? (tables as Record<string, unknown>)[modelProvider]
    : undefined;
  const baseUrl = table && typeof table === "object"
    ? (table as Record<string, unknown>).base_url
    : undefined;
  return typeof baseUrl === "string" ? baseUrl : CODEX_OWN_ENDPOINT;
}

interface ThreadRow {
  id: string;
  model_provider: string;
  history_mode: string;
}

function paginatedRollout(id: string, modelProvider: string): string {
  return JSON.stringify({
    ordinal: 0,
    type: "session_meta",
    payload: { id, history_mode: "paginated", model_provider: modelProvider },
  }) + "\n";
}

/** Seed one home: the config bytes, plus a paginated row and rollout per conversation. */
function seedHome(
  codexHome: string,
  configText: string,
  conversations: readonly { id: string; provider: string }[],
): Map<string, string> {
  writeFileSync(join(codexHome, "config.toml"), configText);
  const db = new Database(join(codexHome, "state_5.sqlite"));
  db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, model_provider TEXT, history_mode TEXT)");
  const rollouts = new Map<string, string>();
  for (const conversation of conversations) {
    const path = join(codexHome, conversation.id + ".jsonl");
    const bytes = paginatedRollout(conversation.id, conversation.provider);
    writeFileSync(path, bytes);
    rollouts.set(path, bytes);
    db.run(
      "INSERT INTO threads VALUES (?, ?, ?, 'paginated')",
      conversation.id,
      path,
      conversation.provider,
    );
  }
  db.close();
  return rollouts;
}

function readThreads(codexHome: string): ThreadRow[] {
  const db = new Database(join(codexHome, "state_5.sqlite"), { readonly: true });
  const rows = db
    .query<ThreadRow, []>("SELECT id, model_provider, history_mode FROM threads ORDER BY id")
    .all();
  db.close();
  return rows;
}

function readConfig(codexHome: string): Record<string, unknown> {
  return Bun.TOML.parse(readFileSync(join(codexHome, "config.toml"), "utf8")) as Record<string, unknown>;
}

function runChild(
  codexHome: string,
  ocxHome: string,
  script: string,
  extraEnv: Record<string, string> = {},
): { stdout: string; stderr: string; status: number } {
  // Windows can inherit `Path`. Leaving it beside an overriding `PATH` may hand the child the host value.
  const overrides = { ...extraEnv, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: "", OPENCODEX_HOME: ocxHome };
  const replaced = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
  const inherited = Object.entries(process.env).filter(([key]) => !replaced.has(key.toLowerCase()));
  const result = spawnSync(process.execPath, ["--eval", script], {
    cwd: repoRoot,
    env: { ...Object.fromEntries(inherited), ...overrides },
    encoding: "utf8",
    timeout: SPAWN_BUDGET_MS - 5_000,
  });
  return {
    stdout: result.stdout?.trim() ?? "",
    stderr: result.stderr?.trim() ?? "",
    status: result.status ?? 1,
  };
}

const SETTINGS_SCRIPT = `
const { handleManagementAPI } = await import("./src/server/management-api");
const { writeRuntimePort } = await import("./src/config/process-state");
const { startupHealthFixture } = await import("./tests/helpers/startup-health");
const { catalogConvergenceFactory } = await import("./tests/helpers/catalog-convergence");
const rt = await import("./src/codex/runtime");
const { readFileSync } = await import("node:fs");
const config = { port: 10100, defaultProvider: "openai", providers: {} };
writeRuntimePort({ pid: process.pid, port: config.port });
const seed = version => rt.setCodexRuntimeResolveCacheForTests({
  runtime: { command: "codex", source: "installed", version }, failures: [],
});
async function request(body) {
  const req = new Request("http://127.0.0.1:10100/api/settings", {
    method: body ? "PUT" : "GET", headers: { host: "127.0.0.1:10100", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await handleManagementAPI(req, new URL(req.url), config, {
    saveConfigPreservingClaudeCode: () => {},
    getCachedStartupHealth: async () => startupHealthFixture(),
    createManagementConvergeCodex: catalogConvergenceFactory(() => {}),
  });
  if (res.status !== 200) throw Error("Settings failed " + res.status);
  return (await res.json()).codexDesktopSwitches;
}
`;

const INJECT_SCRIPT = [
  'const { injectCodexConfig } = require("./src/codex/inject");',
  'const result = await injectCodexConfig(' + PORT + ', JSON.parse(process.env.TEST_OCX_CONFIG));',
  "console.log(JSON.stringify(result));",
].join("\n");

// Supply the selected CLI explicitly so a fixture never inherits the host CLI version.
function withRuntime(version: string | null, script = INJECT_SCRIPT): string {
  return [
    'const rt = require("./src/codex/runtime");',
    'rt.setCodexRuntimeResolveCacheForTests({ runtime: { command: "codex", source: "installed", version: ' + JSON.stringify(version) + ' }, failures: [] });',
    script,
  ].join("\n");
}

const RESTORE_SCRIPT = [
  'const { restoreNativeCodex } = require("./src/codex/inject");',
  "console.log(JSON.stringify(restoreNativeCodex()));",
].join("\n");

/** Run a child and parse its single JSON line, reporting the child's stderr when it failed. */
function runJson(
  codexHome: string,
  ocxHome: string,
  script: string,
  extraEnv: Record<string, string> = {},
): Record<string, unknown> {
  const child = runChild(codexHome, ocxHome, script, extraEnv);
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout) as Record<string, unknown>;
}

describe("paginated transition destinations (#5321)", () => {
  let codexHome: string;
  let ocxHome: string;

  beforeEach(() => {
    codexHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-l4-codex-")));
    ocxHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-l4-home-")));
  });

  afterEach(() => {
    removeTreeWithRetry(codexHome);
    removeTreeWithRetry(ocxHome);
  });

  test("enabling on a paginated openai home keeps every conversation reaching this proxy", () => {
    const catalogPath = join(codexHome, "opencodex-catalog.json");
    writeFileSync(catalogPath, JSON.stringify({ models: [{ slug: "vendor/routed-model" }] }));
    const rollouts = seedHome(codexHome, 'model = "gpt-5.5"\n', [
      { id: "already-openai", provider: "openai" },
      { id: "already-routed", provider: "opencodex" },
    ]);
    const before = readThreads(codexHome);

    const applied = runJson(codexHome, ocxHome, withRuntime("0.165.0"), {
      TEST_OCX_CONFIG: JSON.stringify({ codexDesktopAuthless: true }),
    });
    expect(applied).toMatchObject({
      success: true,
      historyPreflightFailureReason: HISTORY_RELABEL_STANDS_DOWN,
    });

    const config = readConfig(codexHome);
    // Each conversation the home already had, resolved through whichever entry its own tag
    // names. The openai-tagged one is the case #5321 was about: it is never relabeled, so the
    // retained root override is the only thing keeping it off Codex's own endpoint.
    for (const row of readThreads(codexHome)) {
      expect(destinationOf(config, row.model_provider)).toBe(PROXY_BASE_URL);
    }
    // The conversation created next reads the root model_provider, so the id it names has to
    // exist as a table and that table has to point here.
    expect(config.model_provider).toBe("opencodex");
    expect(destinationOf(config, config.model_provider as string)).toBe(PROXY_BASE_URL);
    expect(config.model_catalog_json).toBe("opencodex-catalog.json");
    expect(existsSync(join(codexHome, config.model_catalog_json as string))).toBe(true);
    // Preserving those destinations may not cost a history byte or a row: the ordinals in a
    // paginated rollout belong to Codex's own writer.
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
    expect(readThreads(codexHome)).toEqual(before);
  });

  for (const mode of ["codexDesktopAuthless", "codexClientCompaction"]) {
    test(mode + " rechecks expired settings evidence before switching a paginated home", () => {
      const original = 'model = "gpt-5.5"\n';
      const rollouts = seedHome(codexHome, original, [{ id: "openai", provider: "openai" }]);
      const before = readThreads(codexHome);
      const command = join(ocxHome, process.platform === "win32" ? "codex.cmd" : "codex");
      writeFileSync(command, process.platform === "win32"
        ? "@echo off\r\necho codex-cli 0.180.0\r\n"
        : "#!/bin/sh\necho codex-cli 0.180.0\n", { mode: 0o755 });
      if (mode === "codexClientCompaction") {
        writeFileSync(join(ocxHome, "codex-runtime.json"), JSON.stringify({
          version: 1, command, source: "installed", selectedVersion: "0.165.0",
          updatedAt: "2026-11-10T00:00:00.000Z",
        }));
      }
      const script = [
        'const rt = require("./src/codex/runtime");',
        'const now = Date.now();',
        'rt.setCodexRuntimeResolveCacheForTests({ runtime: { command: process.env.CODEX_CLI_PATH, source: "environment", version: "0.165.0" }, failures: [] });',
        'Date.now = () => now + 30_000;',
        'if (rt.getCodexRuntimeSnapshot("settings").runtime.version !== "0.165.0") throw Error("expected display cache");',
        INJECT_SCRIPT,
      ].join("\n");
      const result = runJson(codexHome, ocxHome, script, {
        CODEX_CLI_PATH: command, TEST_OCX_CONFIG: JSON.stringify({ [mode]: true }),
      });
      expect(result).toMatchObject({ success: false, historyPreflightFailureReason: HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED });
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(original);
      expect(readThreads(codexHome)).toEqual(before);
      for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
    });
  }

  for (const change of ["unknown", "selection", "update", "expired", "invalidated after publication"]) {
    test("preserves paginated history when CLI evidence is " + change, () => {
      const original = 'model = "gpt-5.5"\n';
      const rollouts = seedHome(codexHome, original, [{ id: "keep", provider: "openai" }]);
      const before = readThreads(codexHome);
      const mutation = change === "selection" ? 'process.env.CODEX_CLI_PATH = "changed";'
        : change === "update" ? "rt.clearCodexRuntimeResolveCache();"
        : "const now = Date.now(); Date.now = () => now + 16_000;";
      const script = change === "unknown" ? withRuntime(null) : withRuntime("0.165.0", [
        change === "invalidated after publication"
          ? 'require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") rt.clearCodexRuntimeResolveCache(); });'
          : 'require("./src/codex/inject").setBeforeHistoryArtifactCommitForTests(() => { ' + mutation + ' });',
        INJECT_SCRIPT,
      ].join("\n"));
      const result = runJson(codexHome, ocxHome, script, {
        TEST_OCX_CONFIG: JSON.stringify({ codexDesktopAuthless: true }),
      });
      expect(result).toMatchObject({ success: false, historyPreflightFailureReason: "history_paginated_openai_version_unverified" });
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(original);
      expect(existsSync(join(codexHome, "opencodex.config.toml"))).toBe(false);
      expect(readThreads(codexHome)).toEqual(before);
      for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
    });
  }

  for (const [mode, enabled] of [
    ["codexDesktopAuthless", true], ["codexClientCompaction", true], ["codexDesktopAuthless", false],
  ] as const) {
    test(`${mode}=${enabled} reports a deferred write and retries only an explicit save`, () => {
      const original = 'model = "gpt-5.5"\n';
      const rollouts = seedHome(codexHome, original, [{ id: "kept", provider: "openai" }]);
      const before = readThreads(codexHome);
      const result = runJson(codexHome, ocxHome, `
        ${SETTINGS_SCRIPT}
        const intent = { ${mode}: ${enabled} };
        if (!${enabled}) {
          // Turning off Authless still needs the provider table while Compaction is enabled.
          seed("0.165.0");
          await request({ codexDesktopAuthless: true, codexClientCompaction: true });
        }
        const readConfig = () => readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
        const initial = readConfig();
        seed(null);
        const deferred = await request(intent);
        seed("0.165.0");
        const read = await request();
        const unrelated = await request({ streamMode: "auto" });
        const unchanged = readConfig() === initial;
        const { setBeforeHistoryArtifactCommitForTests } = await import("./src/codex/inject");
        setBeforeHistoryArtifactCommitForTests(() => rt.clearCodexRuntimeResolveCache());
        const invalidated = await request(intent);
        setBeforeHistoryArtifactCommitForTests(undefined);
        seed("0.180.0");
        const locked = await request(intent);
        seed("0.165.0");
        const retry = await request(intent);
        const settled = await request(intent);
        console.log(JSON.stringify({ deferred, read, unrelated, unchanged, invalidated, locked, retry, settled }));
      `);
      const pending = { [mode]: { stored: enabled, effective: null }, authSource: { presentsCodexAccount: null } };
      expect(result).toMatchObject({
        deferred: { ...pending, apply: { applied: false, reason: "history_version_unverified", retryable: true } },
        read: { ...pending, apply: { applied: false, reason: "native_config_pending" } },
        unrelated: { ...pending, apply: { applied: false, reason: "native_config_pending" } },
        unchanged: true,
        invalidated: { ...pending, apply: { applied: false, reason: "history_version_unverified", retryable: true } },
        locked: { ...pending, apply: { applied: false, reason: "injection_refused", retryable: false } },
        retry: { [mode]: { effective: enabled }, apply: { applied: true } },
        settled: { apply: { applied: false, reason: "not_requested" } },
      });
      expect(readConfig(codexHome).model_provider).toBe("opencodex");
      expect(readThreads(codexHome)).toEqual(before);
      for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
    });
  }

  for (const [driver, delay] of [["sync", 16_000], ["async", 16_000], ["async", 14_999]] as const) {
    test(`${driver} preserves selected probe age after ${delay}ms of alternatives and warm reads`, () => {
      const fixture = (name: string) => {
        const directory = join(ocxHome, name);
        mkdirSync(directory);
        const path = join(directory, process.platform === "win32" ? "codex.cmd" : "codex");
        writeFileSync(path, process.platform === "win32"
          ? '@echo off\r\necho probe > "%~f0.seen"\r\necho codex-cli 0.165.0\r\n'
          : '#!/bin/sh\necho probe > "$0.seen"\necho codex-cli 0.165.0\n', { mode: 0o755 });
        return path;
      };
      const chosen = fixture("chosen");
      const saved = fixture("saved");
      const other = fixture("other");
      writeFileSync(join(ocxHome, "codex-runtime.json"), JSON.stringify({
        version: 1, command: saved, source: "installed", selectedVersion: "0.165.0",
        updatedAt: "2026-11-10T00:00:00.000Z",
      }));
      const result = runJson(codexHome, ocxHome, `
        const rt = await import("./src/codex/runtime");
        const { existsSync } = await import("node:fs");
        const elapsed = () => (existsSync(${JSON.stringify(saved + ".seen")}) ? 8000 : 0)
          + (existsSync(${JSON.stringify(other + ".seen")}) ? ${delay - 8000} : 0);
        // Advance a fake clock at each later probe, without waiting or changing system time.
        const start = Date.now();
        let tick = 0;
        Date.now = () => start + elapsed() + tick;
        if ("${driver}" === "sync") rt.resolveCodexRuntime();
        const cold = await rt.observeCodexRuntimeForHistory();
        const warm = await rt.observeCodexRuntimeForHistory();
        tick = 1;
        const expired = await rt.observeCodexRuntimeForHistory();
        const display = rt.getCodexRuntimeSnapshot("settings").runtime;
        console.log(JSON.stringify({
          elapsed: elapsed(), selected: display.command === process.env.CODEX_CLI_PATH,
          version: display.version, cold: cold !== null, warm: warm !== null,
          expired: expired === null, stillCurrent: warm?.isCurrent() ?? false,
          catalog: rt.peekCodexRuntimeProcessCache().kind,
        }));
      `, { CODEX_CLI_PATH: chosen, PATH: join(ocxHome, "other") });
      expect(result).toEqual({
        elapsed: delay, selected: true, version: "0.165.0", cold: delay < 15_000, warm: delay < 15_000,
        expired: true, stillCurrent: false, catalog: "available",
      });
    });
  }

  test("the last switch off does not retire an admission-token route", () => {
    const original = 'model_provider = "opencodex"\n[model_providers.opencodex]\n'
      + 'base_url = "http://127.0.0.1:10100/v1"\nrequires_openai_auth = true\n';
    writeFileSync(join(codexHome, "config.toml"), original);
    const result = runJson(codexHome, ocxHome, `
      ${SETTINGS_SCRIPT}
      config.hostname = "192.168.1.20";
      seed("0.165.0");
      const read = await request();
      const repeat = await request({ codexDesktopAuthless: false });
      console.log(JSON.stringify({ read, repeat }));
    `);
    const unchanged = { apply: { reason: "not_requested" } };
    expect(result).toMatchObject({ read: unchanged, repeat: unchanged });
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(original);
  });

  for (const key of ["codexDesktopAuthless", "codexClientCompaction"]) {
    test(key + " retries turning the last switch off after lock contention", () => {
      const rollouts = seedHome(codexHome, 'model = "gpt-5.5"\n', [{ id: "kept", provider: "openai" }]);
      const before = readThreads(codexHome);
      const result = runJson(codexHome, ocxHome, `
        ${SETTINGS_SCRIPT}
        const { acquireConfigWriteLock, releaseConfigWriteLock } = await import("./src/codex/config-write-lock");
        seed("0.165.0");
        const enabled = await request({ ${key}: true });
        const path = process.env.CODEX_HOME + "/config.toml";
        const active = readFileSync(path, "utf8");
        const lock = await acquireConfigWriteLock(path, { timeoutMs: 0 });
        if (!lock.ok) throw Error("fixture lock unavailable");
        const off = { ${key}: false };
        let busy;
        try { busy = await request(off); } finally { releaseConfigWriteLock(lock.handle); }
        const read = await request();
        const unrelated = await request({ streamMode: "auto" });
        const unchanged = readFileSync(path, "utf8") === active;
        const retry = await request(off);
        const settled = await request(off);
        console.log(JSON.stringify({ enabled, busy, read, unrelated, unchanged, retry, settled }));
      `);
      const pending = { [key]: { stored: false, effective: null }, authSource: { presentsCodexAccount: null } };
      expect(result).toMatchObject({
        enabled: { apply: { applied: true } },
        busy: { ...pending, apply: { reason: "write_lock_busy", retryable: true } },
        read: { ...pending, apply: { reason: "native_config_pending" } },
        unrelated: { ...pending, apply: { reason: "native_config_pending" } },
        unchanged: true,
        retry: { [key]: { effective: false }, apply: { applied: true } },
        settled: { apply: { reason: "not_requested" } },
      });
      expect(readConfig(codexHome).model_provider).not.toBe("opencodex");
      expect(readConfig(codexHome).model_providers).toHaveProperty("opencodex");
      expect(readThreads(codexHome)).toEqual(before);
      for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
    });
  }

  test.each(["before-commit", "after-artifacts"])("late pagination at %s defers Compaction until a fresh version check", stage => {
    const original = 'model = "gpt-5.5"\n';
    const rollouts = seedHome(codexHome, original, [{ id: "kept", provider: "openai" }]);
    const before = readThreads(codexHome);
    const result = runJson(codexHome, ocxHome, `
      ${SETTINGS_SCRIPT}
      const { Database } = await import("bun:sqlite");
      const { setBeforeHistoryArtifactCommitForTests, setHistoryArtifactStageForTests } = await import("./src/codex/inject");
      const setMode = mode => {
        const db = new Database(process.env.CODEX_HOME + "/state_5.sqlite");
        db.run("UPDATE threads SET history_mode = ?", [mode]);
        db.close();
      };
      const intent = { codexClientCompaction: true };
      setMode("legacy");
      seed("0.165.0");
      if ("${stage}" === "before-commit") setBeforeHistoryArtifactCommitForTests(() => setMode("paginated"));
      else setHistoryArtifactStageForTests(at => { if (at === "after-artifacts") setMode("paginated"); });
      const deferred = await request(intent);
      setBeforeHistoryArtifactCommitForTests(undefined);
      setHistoryArtifactStageForTests(undefined);
      const unchanged = readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8") === ${JSON.stringify(original)};
      seed("0.180.0");
      const refused = await request(intent);
      seed("0.165.0");
      const retry = await request(intent);
      console.log(JSON.stringify({ deferred, unchanged, refused, retry }));
    `);
    expect(result).toMatchObject({
      deferred: {
        apply: { applied: false, reason: "history_version_unverified", retryable: true },
        codexClientCompaction: { stored: true, effective: null },
      },
      unchanged: true,
      refused: { apply: { reason: "injection_refused", retryable: false } },
      retry: { apply: { applied: true } },
    });
    expect(readThreads(codexHome)).toEqual(before);
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("v1 reconciliation uses the confirmed CLI without invalidating its own history evidence", () => {
    const rollouts = seedHome(codexHome, 'model = "gpt-5.5"\n[features]\nmulti_agent_v2 = true\n',
      [{ id: "kept", provider: "openai" }]);
    const before = readThreads(codexHome);
    const command = join(ocxHome, process.platform === "win32" ? "codex.cmd" : "codex");
    writeFileSync(command, process.platform === "win32"
      ? '@echo off\r\nif "%~1"=="--version" (echo codex-cli 0.165.0 & exit /b 0)\r\nif not "%~1 %~2 %~3"=="features disable multi_agent_v2" exit /b 1\r\n(echo model = "gpt-5.5"& echo [features]& echo multi_agent_v2 = false) > "%CODEX_HOME%\\config.toml"\r\n'
      : '#!/bin/sh\nif [ "$1" = "--version" ]; then echo codex-cli 0.165.0; exit 0; fi\n[ "$*" = "features disable multi_agent_v2" ] || exit 1\nprintf \'model = "gpt-5.5"\\n[features]\\nmulti_agent_v2 = false\\n\' > "$CODEX_HOME/config.toml"\n',
    { mode: 0o755 });
    const result = runJson(codexHome, ocxHome, INJECT_SCRIPT, {
      CODEX_CLI_PATH: command, TEST_OCX_CONFIG: JSON.stringify({ multiAgentMode: "v1", codexDesktopAuthless: true }),
    });
    expect(result.success).toBe(true);
    expect(readConfig(codexHome)).toMatchObject({ model_provider: "opencodex", features: { multi_agent_v2: false } });
    expect(existsSync(join(ocxHome, "codex-runtime.json"))).toBe(false);
    expect(readThreads(codexHome)).toEqual(before);
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("#8191: on Codex 0.166 or later the same home is refused and nothing changes", () => {
    const catalogPath = join(codexHome, "opencodex-catalog.json");
    writeFileSync(catalogPath, JSON.stringify({ models: [{ slug: "vendor/routed-model" }] }));
    const rollouts = seedHome(codexHome, 'model = "gpt-5.5"\n', [
      { id: "already-openai", provider: "openai" },
      { id: "already-routed", provider: "opencodex" },
    ]);
    const beforeThreads = readThreads(codexHome);
    const beforeConfig = readFileSync(join(codexHome, "config.toml"), "utf8");
    // A fresh version agrees with the selection on disk.
    writeFileSync(join(ocxHome, "codex-runtime.json"), JSON.stringify({
      version: 1, command: "codex", source: "installed", selectedVersion: "0.166.0-alpha.6",
      updatedAt: "2026-11-10T00:00:00.000Z",
    }));

    const applied = runJson(codexHome, ocxHome, withRuntime("0.166.0-alpha.6"), {
      TEST_OCX_CONFIG: JSON.stringify({ codexDesktopAuthless: true }),
    });
    expect(applied).toMatchObject({
      success: false,
      historyPreflightFailureReason: HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
    });
    expect(String(applied.message)).toContain("syncResumeHistory");
    // Refused before any write: the config, every row and every rollout byte are as they were.
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(beforeConfig);
    expect(readThreads(codexHome)).toEqual(beforeThreads);
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("#8191: the client-compaction form is refused on Codex 0.166 too, unless syncResumeHistory is off", () => {
    writeFileSync(join(codexHome, "opencodex-catalog.json"), JSON.stringify({ models: [{ slug: "vendor/routed-model" }] }));
    const rollouts = seedHome(codexHome, 'model = "gpt-5.5"\n', [
      { id: "already-openai", provider: "openai" },
      { id: "already-routed", provider: "opencodex" },
    ]);
    const beforeThreads = readThreads(codexHome);
    const beforeConfig = readFileSync(join(codexHome, "config.toml"), "utf8");
    writeFileSync(join(ocxHome, "codex-runtime.json"), JSON.stringify({
      version: 1, command: "codex", source: "installed", selectedVersion: "0.166.0-alpha.6",
      updatedAt: "2026-11-10T00:00:00.000Z",
    }));

    // This form never relabels history, so its preflight scans no rows; the lock must still see them.
    const refused = runJson(codexHome, ocxHome, withRuntime("0.166.0-alpha.6"), {
      TEST_OCX_CONFIG: JSON.stringify({ codexClientCompaction: true }),
    });
    expect(refused).toMatchObject({
      success: false,
      historyPreflightFailureReason: HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
    });
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(beforeConfig);
    expect(readThreads(codexHome)).toEqual(beforeThreads);
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);

    // The documented opt-out still switches, and still touches no conversation.
    const applied = runJson(codexHome, ocxHome, withRuntime("0.166.0-alpha.6"), {
      TEST_OCX_CONFIG: JSON.stringify({ codexClientCompaction: true, syncResumeHistory: false }),
    });
    expect(applied).toMatchObject({ success: true });
    expect(readThreads(codexHome)).toEqual(beforeThreads);
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("a root override the operator owns is neither taken over nor removed by the restore", () => {
    const operatorUrl = "https://gateway.operator.example/v1";
    const rollouts = seedHome(codexHome, [
      'openai_base_url = "' + operatorUrl + '"',
      'user_owned = "keep-me"',
      'model = "gpt-5.5"',
      "",
    ].join("\n"), [{ id: "already-openai", provider: "openai" }]);

    const applied = runJson(codexHome, ocxHome, withRuntime("0.165.0"), {
      TEST_OCX_CONFIG: JSON.stringify({ codexDesktopAuthless: true }),
    });
    expect(applied.success).toBe(true);

    const written = readFileSync(join(codexHome, "config.toml"), "utf8");
    const config = Bun.TOML.parse(written) as Record<string, unknown>;
    // Their line, their destination. The marker that would claim the line as ours is never
    // written above it, which is what stops a later restore from deleting their setting.
    expect(config.openai_base_url).toBe(operatorUrl);
    expect(written).not.toContain(OCX_ROUTING_MARKER_LINE + "\nopenai_base_url");
    expect(destinationOf(config, "openai")).toBe(operatorUrl);
    // The transition is still a transition: new threads reach this proxy through the table.
    expect(destinationOf(config, config.model_provider as string)).toBe(PROXY_BASE_URL);

    expect(runJson(codexHome, ocxHome, RESTORE_SCRIPT).success).toBe(true);
    const afterRestore = readConfig(codexHome);
    expect(afterRestore.openai_base_url).toBe(operatorUrl);
    expect(afterRestore.user_owned).toBe("keep-me");
    expect(afterRestore.model_provider).toBeUndefined();
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("an admission-token home is refused rather than reported as supported", () => {
    const original = 'model = "gpt-5.5"\n';
    const rollouts = seedHome(codexHome, original, [{ id: "already-openai", provider: "openai" }]);
    const before = readThreads(codexHome);

    const script = [
      'const { injectCodexConfig } = require("./src/codex/inject");',
      'const result = await injectCodexConfig(' + PORT + ', {}, { routingTarget: {',
      '  baseUrl: "https://hub.example.test/v1",',
      "  requiresAdmissionToken: true,",
      '  tokenEnv: "OPENCODEX_API_AUTH_TOKEN",',
      "} });",
      "console.log(JSON.stringify(result));",
    ].join("\n");
    expect(runJson(codexHome, ocxHome, script)).toMatchObject({
      success: false,
      historyPreflightFailureReason: HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE,
    });
    // Codex's built-in openai entry carries no admission header, so there is no root override
    // this form can own. Refusing has to mean nothing was written: a refusal reported beside a
    // half-applied config is the state an operator cannot diagnose without reading the file.
    expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toBe(original);
    expect(existsSync(join(codexHome, "opencodex.config.toml"))).toBe(false);
    expect(readThreads(codexHome)).toEqual(before);
    for (const [path, bytes] of rollouts) expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("a missing database and an unreadable manifest stay their own failure class", () => {
    const original = 'model = "gpt-5.5"\n';
    writeFileSync(join(codexHome, "config.toml"), original);
    const rolloutPath = join(codexHome, "manifest-owned.jsonl");
    writeFileSync(rolloutPath, JSON.stringify({
      type: "session_meta",
      payload: { id: "manifest-owned", model_provider: "openai", source: "cli" },
    }) + "\n");

    // No state database at all, and a manifest that still owns restore work. The manifest name
    // is derived inside the child, because it binds to the path spelling the runtime resolves.
    const script = [
      'const fs = require("node:fs");',
      'const { dirname, join } = require("node:path");',
      'const { historyBackupPathFor, preflightCodexHistoryInjection } = require("./src/codex/history-provider");',
      'const { resolveCodexStateDbPath } = require("./src/codex/paths");',
      'const { injectCodexConfig } = require("./src/codex/inject");',
      "const dbPath = resolveCodexStateDbPath();",
      "const manifestPath = historyBackupPathFor(dbPath);",
      "const manifest = JSON.parse(process.env.TEST_OCX_MANIFEST);",
      "manifest.stateDbPath = dbPath;",
      "fs.mkdirSync(dirname(manifestPath), { recursive: true });",
      "fs.writeFileSync(manifestPath, JSON.stringify(manifest));",
      "const missing = {",
      "  preflight: preflightCodexHistoryInjection(false, true),",
      '  inject: await injectCodexConfig(' + PORT + ', {}),',
      "};",
      'fs.writeFileSync(manifestPath, "{ not json");',
      "const unreadable = {",
      "  preflight: preflightCodexHistoryInjection(false, true),",
      '  inject: await injectCodexConfig(' + PORT + ', {}),',
      "};",
      'const config = fs.readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");',
      "console.log(JSON.stringify({ missing, unreadable, config, dbAbsent: !fs.existsSync(dbPath) }));",
    ].join("\n");
    const observed = runJson(codexHome, ocxHome, script, {
      TEST_OCX_MANIFEST: JSON.stringify(validHistoryBackupFixture("", rolloutPath)),
    }) as {
      dbAbsent: boolean;
      config: string;
      missing: { preflight: string; inject: { success: boolean; historyPreflightFailureReason?: string } };
      unreadable: { preflight: string; inject: { success: boolean; historyPreflightFailureReason?: string } };
    };

    expect(observed.dbAbsent).toBe(true);
    // Neither condition may be folded into the path that completes a transition. The two
    // stand-down reasons are the supported path; these are not, they are distinct from each
    // other, and each one stops the injector before it writes.
    const standDown = [HISTORY_RELABEL_STANDS_DOWN, HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE];
    for (const observation of [observed.missing, observed.unreadable]) {
      expect(typeof observation.preflight).toBe("string");
      expect(standDown).not.toContain(observation.preflight);
      expect(observation.inject.success).toBe(false);
      expect(observation.inject.historyPreflightFailureReason).toBe(observation.preflight);
    }
    expect(observed.unreadable.preflight).not.toBe(observed.missing.preflight);
    expect(observed.config).toBe(original);
  });
});
