import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspectCodexAdvisorRegistration, syncCodexAdvisorRegistration } from "../../src/advisor/codex-mcp-config";
import { getAgentsEnabled, getAgentsMaxDepth, getAgentsMaxThreads, getLogicalMaxThreads, getMaxConcurrentThreads, hasAgentsMaxThreads, isMultiAgentV2Enabled, transitionMultiAgentV2 } from "../../src/codex/features";
import { cmdV2 } from "../../src/cli/v2";
import { prepareInjectedV1SurfaceReconcile, setCodexMultiAgentV2ToggleForTests } from "../../src/codex/inject/multi-agent-v2";
import { saveConfig } from "../../src/config";
import { CONFIG_UNINSTALL_MANIFEST, configPathOwnership, initializeConfigOwnership, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { handleManagementAPI } from "../../src/server/management-api";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function fixtureConfig(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-canonical-limit-"));
  const path = join(dir, "config.toml");
  writeFileSync(path, content);
  return path;
}

describe("canonical [agents] thread-limit compatibility", () => {
  test("canonical-only and old-only configs expose the stored limit", () => {
    for (const key of ["max_concurrent_threads_per_session", "max_threads"]) {
      const path = fixtureConfig(`[agents]\n${key} = 16\n`);
      expect(hasAgentsMaxThreads(path)).toBe(true);
      expect(getAgentsMaxThreads(path)).toBe(16);
      expect(getLogicalMaxThreads(path)).toBe(16);
    }
    const prose = fixtureConfig('[agents]\nhint = """\nmax_concurrent_threads_per_session = 99\n"""\n');
    expect(hasAgentsMaxThreads(prose)).toBe(false);
    expect(getAgentsMaxThreads(prose)).toBe(null);
  });

  test("canonical presence takes precedence even when its value is invalid", () => {
    const conflicting = fixtureConfig("[agents]\nmax_threads = 6\nmax_concurrent_threads_per_session = 16\n");
    expect(getAgentsMaxThreads(conflicting)).toBe(16);
    expect(getLogicalMaxThreads(conflicting)).toBe(16);
    const invalid = fixtureConfig("[agents]\nmax_concurrent_threads_per_session = 0\nmax_threads = 6\n");
    expect(hasAgentsMaxThreads(invalid)).toBe(true);
    expect(getAgentsMaxThreads(invalid)).toBe(null);
  });

  test("a CRLF file with commented table headers reads like the LF file", () => {
    const config = "[agents] # mine\nenabled = false # off\nmax_depth = 2 # nested\n\n[features.multi_agent_v2] # v2\nenabled = true\nmax_concurrent_threads_per_session = 9 # total\n";
    for (const content of [config, config.replaceAll("\n", "\r\n")]) {
      const path = fixtureConfig(content);
      expect(getAgentsEnabled(path)).toBe(false);
      expect(getAgentsMaxDepth(path)).toBe(2);
      expect(getMaxConcurrentThreads(path)).toBe(9);
    }
  });

  test("V1 edits canonical16 to canonical6 without a misleading legacy6 alias", () => {
    const path = fixtureConfig("[agents]\nmax_concurrent_threads_per_session = 16 # tuned\nmax_depth = 2\n");
    let toggles = 0;
    expect(transitionMultiAgentV2(false, () => { toggles++; }, { configPath: path, threadLimit: 6 }))
      .toEqual({ ok: true, changed: true, threadLimit: 6 });
    const written = readFileSync(path, "utf8");
    expect(Bun.TOML.parse(written).agents).toEqual({ max_concurrent_threads_per_session: 6, max_depth: 2 });
    expect(written).toContain("# tuned");
    expect(getLogicalMaxThreads(path)).toBe(6);
    expect(toggles).toBe(0);
    expect(transitionMultiAgentV2(false, () => { toggles++; }, { configPath: path, threadLimit: 6 }))
      .toEqual({ ok: true, changed: false, threadLimit: 6 });
  });

  test("old-only and identical aliases normalize once, preserving comments and CRLF", () => {
    for (const old of ["max_threads = 6 # old\r\n", "max_threads = 6 # old\r\nmax_concurrent_threads_per_session = 6 # canonical\r\n"]) {
      const path = fixtureConfig(`# keep\r\n[agents]\r\n${old}max_depth = 2\r\n`);
      expect(transitionMultiAgentV2(false, () => {}, { configPath: path })).toMatchObject({ ok: true, threadLimit: 6 });
      const written = readFileSync(path, "utf8");
      expect(Bun.TOML.parse(written).agents).toEqual({ max_concurrent_threads_per_session: 6, max_depth: 2 });
      expect(written).toContain("old");
      if (old.includes("# canonical")) expect(written).toContain("# canonical");
      expect(written.replaceAll("\r\n", "")).not.toContain("\n");
      expect(transitionMultiAgentV2(false, () => {}, { configPath: path })).toMatchObject({ ok: true, changed: false });
    }
  });

  test("conflicting aliases require an explicit replacement before either transition", () => {
    const original = "[agents]\nmax_concurrent_threads_per_session = 16\nmax_threads = 6\n";
    const path = fixtureConfig(original);
    let toggles = 0;
    for (const enabled of [false, true]) {
      expect(transitionMultiAgentV2(enabled, () => { toggles++; }, { configPath: path })).toMatchObject({ ok: false });
      expect(readFileSync(path, "utf8")).toBe(original);
    }
    expect(toggles).toBe(0);
    expect(transitionMultiAgentV2(false, () => { toggles++; }, { configPath: path, threadLimit: 8 }))
      .toMatchObject({ ok: true, threadLimit: 8 });
    expect(Bun.TOML.parse(readFileSync(path, "utf8")).agents).toEqual({ max_concurrent_threads_per_session: 8 });
  });

  test("canonical V1 to V2 round trip retains the existing root-included V2 contract", () => {
    const path = fixtureConfig("[features.multi_agent_v2]\nenabled = false\n\n[agents]\nmax_concurrent_threads_per_session = 16 # tuned\n");
    const flip = (enabled: boolean) => writeFileSync(path, readFileSync(path, "utf8").replace(/^enabled = (?:true|false)$/m, `enabled = ${enabled}`));
    expect(transitionMultiAgentV2(true, flip, { configPath: path })).toMatchObject({ ok: true, threadLimit: 17 });
    expect(hasAgentsMaxThreads(path)).toBe(false);
    expect(getMaxConcurrentThreads(path)).toBe(17);
    expect(transitionMultiAgentV2(false, flip, { configPath: path })).toMatchObject({ ok: true, threadLimit: 16 });
    expect(Bun.TOML.parse(readFileSync(path, "utf8")).agents).toEqual({ max_concurrent_threads_per_session: 16 });
    expect(readFileSync(path, "utf8")).toContain("# tuned");
  });

  test("native V2 thread-limit removal keeps the Advisor digest and the CLI edit", () => {
    const initial = "[features.multi_agent_v2]\r\nenabled = true\r\nmax_concurrent_threads_per_session = 17\r\n";
    const path = fixtureConfig(initial);
    const owner = join(dirname(path), "opencodex");
    const name = "opencodex-advisor";
    const read = () => readFileSync(path, "utf8");
    try {
      expect(syncCodexAdvisorRegistration(path, name, owner, { command: "fixture", args: [], env: {} }))
        .toEqual({ ok: true, changed: true });
      const block = read().slice(initial.length);
      writeFileSync(path, "# operator comment\n".repeat(16) + read());
      const transitioned = transitionMultiAgentV2(false, (enabled, _env, validate) => {
        validate();
        const next = read().replaceAll("\r\n", "\n").replace("enabled = true", `enabled = ${enabled}`);
        writeFileSync(path, "# native CLI edit\n" + next);
      }, { configPath: path });
      expect(transitioned).toEqual({ ok: true, changed: true, threadLimit: 16 });
      expect(getMaxConcurrentThreads(path)).toBe(null);
      expect(getAgentsMaxThreads(path)).toBe(16);
      expect(read()).toStartWith("# native CLI edit\n# operator comment\n");
      expect(read()).toContain(block);
      expect(inspectCodexAdvisorRegistration(path, name, owner).registrationOwner).toBe("opencodex");
    } finally { removeTreeWithRetry(dirname(path)); }
  });

  test.each([
    { enabled: true, editAdvisor: false },
    { enabled: false, editAdvisor: false },
    { enabled: false, editAdvisor: true },
  ])("native feature rewrite with no thread-limit migration preserves Advisor as appropriate (%j)", ({ enabled, editAdvisor }) => {
    const initial = `[features.multi_agent_v2]\r\nenabled = ${!enabled}\r\n`;
    const path = fixtureConfig(initial);
    const owner = join(dirname(path), "opencodex");
    const name = "opencodex-advisor";
    const read = () => readFileSync(path, "utf8");
    try {
      expect(syncCodexAdvisorRegistration(path, name, owner, { command: "fixture", args: [], env: {} }))
        .toEqual({ ok: true, changed: true });
      const block = read().slice(initial.length);
      const transitioned = transitionMultiAgentV2(enabled, (nextEnabled, _env, validate) => {
        validate();
        let next = read().replaceAll("\r\n", "\n").replace(`enabled = ${!enabled}`, `enabled = ${nextEnabled}`);
        if (editAdvisor) next = next.replace('command = "fixture"', 'command = "operator"');
        writeFileSync(path, "# native CLI edit\n" + next);
      }, { configPath: path });
      expect(transitioned).toEqual({ ok: true, changed: true, threadLimit: null });
      const expectedBlock = editAdvisor
        ? block.replaceAll("\r\n", "\n").replace('command = "fixture"', 'command = "operator"')
        : block;
      const expected = `# native CLI edit\n[features.multi_agent_v2]\nenabled = ${enabled}\n`;
      expect(read()).toBe(expected + expectedBlock);
      expect(inspectCodexAdvisorRegistration(path, name, owner).registrationOwner).toBe(editAdvisor ? "operator" : "opencodex");
      expect(syncCodexAdvisorRegistration(path, name, owner)).toEqual({ ok: true, changed: !editAdvisor });
      expect(read()).toBe(editAdvisor ? expected + expectedBlock : expected);
    } finally { removeTreeWithRetry(dirname(path)); }
  });

  test("Advisor EOL repair leaves an existing Codex config outside the uninstall manifest", () => {
    const configDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-advisor-feature-manifest-")));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = configDir;
    try {
      expect(initializeConfigOwnership(configDir)).toBe(true);
      const ownedFile = join(configDir, "owned-fixture.txt");
      writeFileSync(ownedFile, "owned");
      expect(recordOwnedConfigPath(configDir, ownedFile)).toBe(true);
      const codexHome = join(configDir, "codex");
      mkdirSync(codexHome);
      const path = join(codexHome, "config.toml");
      const name = "opencodex-advisor";
      const initial = "[features.multi_agent_v2]\r\nenabled = true\r\n";
      const read = () => readFileSync(path, "utf8");
      const manifestPaths = () => (JSON.parse(readFileSync(join(configDir, CONFIG_UNINSTALL_MANIFEST), "utf8")) as { paths: string[] }).paths;
      writeFileSync(path, initial);
      expect(configPathOwnership(configDir, path)).toBe("unlisted");
      expect(syncCodexAdvisorRegistration(path, name, configDir, { command: "fixture", args: [], env: {} }))
        .toEqual({ ok: true, changed: true });
      const block = read().slice(initial.length);
      expect(manifestPaths()).toContain("owned-fixture.txt");
      const transitioned = transitionMultiAgentV2(false, (enabled, _env, validate) => {
        validate();
        writeFileSync(path, read().replaceAll("\r\n", "\n").replace("enabled = true", `enabled = ${enabled}`));
      }, { configPath: path });
      expect(transitioned).toEqual({ ok: true, changed: true, threadLimit: null });
      expect(read()).toBe("[features.multi_agent_v2]\nenabled = false\n" + block);
      expect(inspectCodexAdvisorRegistration(path, name, configDir).registrationOwner).toBe("opencodex");
      const after = manifestPaths();
      expect(after).toContain("owned-fixture.txt");
      expect(after).not.toContain("codex/config.toml");
      expect(configPathOwnership(configDir, path)).toBe("unlisted");
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(configDir);
    }
  });

  test("canonical no-op preserves numeric formatting and whitespace; old trailing spaces remain valid", () => {
    const original = "[agents]\n  max_concurrent_threads_per_session=0x10   \n";
    const path = fixtureConfig(original);
    expect(transitionMultiAgentV2(false, () => {}, { configPath: path })).toEqual({ ok: true, changed: false, threadLimit: 16 });
    expect(readFileSync(path, "utf8")).toBe(original);
    const old = fixtureConfig("[agents]\nmax_threads = 6   \n");
    expect(transitionMultiAgentV2(false, () => {}, { configPath: old })).toMatchObject({ ok: true, threadLimit: 6 });
    expect(Bun.TOML.parse(readFileSync(old, "utf8")).agents).toEqual({ max_concurrent_threads_per_session: 6 });
  });

  test.each(["max_concurrent_threads_per_session", '"max_concurrent_threads_per_session"', "max_threads", '"max_threads"'])(
    "unrelated valid 64-bit TOML integer cannot erase the structural limit %s", key => {
      const original = `model_context_window = 9007199254740993\n[agents]\n${key} = 0x10 # tuned\n`;
      const path = fixtureConfig(original);
      expect(() => Bun.TOML.parse(original)).toThrow();
      expect(transitionMultiAgentV2(false, () => {}, { configPath: path })).toMatchObject({ ok: true, threadLimit: 16 });
      expect(hasAgentsMaxThreads(path)).toBe(true);
      expect(getAgentsMaxThreads(path)).toBe(16);
      expect(getLogicalMaxThreads(path)).toBe(16);
      expect(readFileSync(path, "utf8")).toContain("model_context_window = 9007199254740993");
      expect(readFileSync(path, "utf8")).toContain("# tuned");
    },
  );

  test("quoted numeric keys normalize while multiline prose remains byte-identical", () => {
    const prose = 'hint = """\n[pretend]\nmax_threads = 99\n"""\n';
    const path = fixtureConfig(`[agents]\n${prose}"max_concurrent_threads_per_session" = 16\n`);
    expect(transitionMultiAgentV2(false, () => {}, { configPath: path, threadLimit: 6 })).toMatchObject({ ok: true, threadLimit: 6 });
    expect(readFileSync(path, "utf8")).toContain(prose);
    expect(Bun.TOML.parse(readFileSync(path, "utf8")).agents).toMatchObject({ max_concurrent_threads_per_session: 6 });
  });

  test("unsupported or duplicate canonical storage refuses without false success", () => {
    for (const original of [
      "agents.max_concurrent_threads_per_session = 16\n",
      "agents = { max_concurrent_threads_per_session = 16 }\n",
      "[agents]\nmax_concurrent_threads_per_session = 16\nmax_concurrent_threads_per_session = 6\n",
      '[agents]\nmax_concurrent_threads_per_session = """\n16\n"""\n',
    ]) {
      const path = fixtureConfig(original);
      expect(transitionMultiAgentV2(false, () => {}, { configPath: path, threadLimit: 6 })).toMatchObject({ ok: false });
      expect(readFileSync(path, "utf8")).toBe(original);
    }
  });

  test("unsafe limits cannot become scientific-notation writes reported as success", () => {
    const original = "[agents]\nmax_concurrent_threads_per_session = 16\n";
    const path = fixtureConfig(original);
    expect(transitionMultiAgentV2(false, () => {}, { configPath: path, threadLimit: 1e20 })).toMatchObject({ ok: false });
    expect(readFileSync(path, "utf8")).toBe(original);
    const unsafe = "[agents]\nmax_threads = 100000000000000000000\n";
    const stored = fixtureConfig(unsafe);
    expect(transitionMultiAgentV2(false, () => {}, { configPath: stored })).toMatchObject({ ok: false });
    expect(readFileSync(stored, "utf8")).toBe(unsafe);
  });
});

describe("canonical management API thread limits", () => {
  test.each([Number.MAX_SAFE_INTEGER + 1, 1e20])("unsafe API limit %s returns 400 before combined mutations", async limit => {
    const original = "[features.multi_agent_v2]\nenabled = false\n\n[agents]\nmax_concurrent_threads_per_session = 16\n";
    const path = fixtureConfig(original);
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    const ocxHome = mkdtempSync(join(tmpdir(), "ocx-unsafe-limit-"));
    process.env.CODEX_HOME = dirname(path);
    process.env.OPENCODEX_HOME = ocxHome;
    const config = { providers: [], multiAgentMode: "v1" } as never;
    let toggles = 0;
    let convergences = 0;
    try {
      const request = new Request("http://localhost/api/v2", {
        method: "PUT", headers: { Host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, multiAgentMode: "v2", agentsEnabled: true, maxConcurrentThreadsPerSession: limit }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), config, {
        toggleCodexMultiAgentV2: () => { toggles++; },
        createManagementConvergeCodex: catalogConvergenceFactory(() => { convergences++; }),
      });
      expect(response?.status).toBe(400);
      expect(await response?.json()).toEqual({ error: "body.maxConcurrentThreadsPerSession must be a safe integer >= 1" });
      expect(toggles).toBe(0);
      expect(convergences).toBe(0);
      expect(config).toEqual({ providers: [], multiAgentMode: "v1" });
      expect(readFileSync(path, "utf8")).toBe(original);
      expect(readdirSync(dirname(path))).toEqual(["config.toml"]);
      expect(readdirSync(ocxHome)).toEqual([]);
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
    }
  });

  test.each([false, true])("API accepts the largest safe backend limit with V2 enabled=%s", async enabled => {
    const path = fixtureConfig(`[features.multi_agent_v2]\nenabled = ${enabled}\n`);
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    process.env.CODEX_HOME = dirname(path);
    process.env.OPENCODEX_HOME = mkdtempSync(join(tmpdir(), "ocx-safe-limit-"));
    let toggles = 0;
    try {
      const request = new Request("http://localhost/api/v2", {
        method: "PUT", headers: { Host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({ maxConcurrentThreadsPerSession: Number.MAX_SAFE_INTEGER }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), { providers: [] } as never, {
        toggleCodexMultiAgentV2: () => { toggles++; }, createManagementConvergeCodex: catalogConvergenceFactory(),
      });
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({ enabled, maxConcurrentThreadsPerSession: Number.MAX_SAFE_INTEGER });
      expect(getLogicalMaxThreads(path)).toBe(Number.MAX_SAFE_INTEGER);
      expect(toggles).toBe(0);
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
    }
  });

  test("hybrid GET and limit-only PUT use canonical agents storage without enabling global V2", async () => {
    const path = fixtureConfig("[features.multi_agent_v2]\nenabled = false\nmax_concurrent_threads_per_session = 17\n\n[agents]\nmax_concurrent_threads_per_session = 16\n");
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    process.env.CODEX_HOME = dirname(path);
    process.env.OPENCODEX_HOME = mkdtempSync(join(tmpdir(), "ocx-canonical-hybrid-"));
    const config = { providers: [], multiAgentMode: "v2", keepNativeChatGptOnV1: true } as never;
    let toggles = 0;
    const deps = { toggleCodexMultiAgentV2: () => { toggles++; }, createManagementConvergeCodex: catalogConvergenceFactory() };
    try {
      const get = new Request("http://localhost/api/v2", { headers: { Host: "localhost" } });
      expect(await (await handleManagementAPI(get, new URL(get.url), config, deps))?.json())
        .toMatchObject({ enabled: false, multiAgentMode: "v2", keepNativeChatGptOnV1: true, maxConcurrentThreadsPerSession: 16 });
      const put = new Request(get.url, {
        method: "PUT", headers: { Host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ maxConcurrentThreadsPerSession: 6 }),
      });
      const response = await handleManagementAPI(put, new URL(put.url), config, deps);
      expect(response?.status).toBe(200);
      expect(await response?.json()).toMatchObject({ enabled: false, multiAgentMode: "v2", keepNativeChatGptOnV1: true, maxConcurrentThreadsPerSession: 6 });
      expect(Bun.TOML.parse(readFileSync(path, "utf8")).agents).toEqual({ max_concurrent_threads_per_session: 6 });
      expect(isMultiAgentV2Enabled(path)).toBe(false);
      expect(getMaxConcurrentThreads(path)).toBe(7);
      expect(toggles).toBe(0);
      const reread = await handleManagementAPI(get, new URL(get.url), config, deps);
      expect(await reread?.json()).toMatchObject({ maxConcurrentThreadsPerSession: 6 });
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
    }
  });

  test("v2-plaintext limit saves mirror V2 total via PUT /api/v2 and ocx v2 threads, and stale agents-only reads null", async () => {
    const path = fixtureConfig("[agents]\nmax_concurrent_threads_per_session = 16\n");
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    const ocxHome = mkdtempSync(join(tmpdir(), "ocx-v2-plaintext-limit-"));
    process.env.CODEX_HOME = dirname(path);
    process.env.OPENCODEX_HOME = ocxHome;
    const config = { providers: [], multiAgentMode: "v2-plaintext" } as never;
    saveConfig(config);
    let toggles = 0;
    const deps = { toggleCodexMultiAgentV2: () => { toggles++; }, createManagementConvergeCodex: catalogConvergenceFactory() };
    const getReq = () => new Request("http://localhost/api/v2", { headers: { Host: "localhost" } });
    const putReq = (body: unknown) => new Request("http://localhost/api/v2", {
      method: "PUT", headers: { Host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      expect(await (await handleManagementAPI(getReq(), new URL("http://localhost/api/v2"), config, deps))?.json())
        .toMatchObject({ enabled: false, multiAgentMode: "v2-plaintext", maxConcurrentThreadsPerSession: null });

      const statusLogs: string[] = [];
      expect(await cmdV2(["status", "--json"], {
        log: { log: (m?: unknown) => { statusLogs.push(String(m)); }, error: () => {} },
      })).toBe(0);
      expect(JSON.parse(statusLogs.at(-1)!).state.maxConcurrentThreadsPerSession).toBe(null);

      const put = await handleManagementAPI(putReq({ maxConcurrentThreadsPerSession: 8 }), new URL("http://localhost/api/v2"), config, deps);
      expect(put?.status).toBe(200);
      expect(await put?.json()).toMatchObject({ enabled: false, multiAgentMode: "v2-plaintext", maxConcurrentThreadsPerSession: 8 });
      expect(isMultiAgentV2Enabled(path)).toBe(false);
      expect(getAgentsMaxThreads(path)).toBe(8);
      expect(getMaxConcurrentThreads(path)).toBe(9);
      expect(toggles).toBe(0);

      const cliLogs: string[] = [];
      expect(await cmdV2(["threads", "12"], {
        log: { log: (m?: unknown) => { cliLogs.push(String(m)); }, error: () => {} },
      })).toBe(0);
      expect(cliLogs.join("\n")).not.toContain("(v1)");
      expect(isMultiAgentV2Enabled(path)).toBe(false);
      expect(getAgentsMaxThreads(path)).toBe(12);
      expect(getMaxConcurrentThreads(path)).toBe(13);

      const outOfRange = await handleManagementAPI(putReq({ maxConcurrentThreadsPerSession: 1_000_001 }), new URL("http://localhost/api/v2"), config, deps);
      expect(outOfRange?.status).toBe(502);
      expect(getAgentsMaxThreads(path)).toBe(12);
      expect(getMaxConcurrentThreads(path)).toBe(13);

      // Non-decimal TOML integers decode and replace cleanly without duplicate keys,
      // and v2-plaintext CLI commands preserve the authoritative V2 limit over stale [agents].
      writeFileSync(path, "[agents]\nmax_concurrent_threads_per_session = 16\n\n[features.multi_agent_v2]\nenabled = false\nmax_concurrent_threads_per_session = 1_7\n");
      expect(getMaxConcurrentThreads(path)).toBe(17);
      const getUnderscored = await handleManagementAPI(new Request("http://localhost/api/v2", { headers: { Host: "localhost" } }), new URL("http://localhost/api/v2"), config, deps);
      expect((await getUnderscored?.json())?.maxConcurrentThreadsPerSession).toBe(16);

      writeFileSync(path, "[agents]\nmax_concurrent_threads_per_session = 16\n\n[features.multi_agent_v2]\nenabled = false\nmax_concurrent_threads_per_session = 0x11\n");
      expect(getMaxConcurrentThreads(path)).toBe(17);
      const v1Cfg = { providers: [], multiAgentMode: "v1" } as never;
      saveConfig(v1Cfg);
      const addPin = await handleManagementAPI(putReq({ multiAgentModeByModel: { "xai/grok-4.7": "v2" } }), new URL("http://localhost/api/v2"), v1Cfg, deps);
      expect(addPin?.status).toBe(200);
      expect(Bun.TOML.parse(readFileSync(path, "utf8"))).toBeDefined();

      const syncStub = async () => ({ status: "applied", ok: true, added: 0, catalogPath: null, catalogExists: true, catalogWritten: false, cacheSynced: false, message: "fixture" });
      const silentLog = { log: () => {}, error: () => {} };
      writeFileSync(path, "[agents]\nmax_concurrent_threads_per_session = 16\n\n[features.multi_agent_v2]\nenabled = false\nmax_concurrent_threads_per_session = 5\n");
      saveConfig(config);
      expect(await cmdV2(["off"], { sync: syncStub, log: silentLog })).toBe(0);
      expect(getMaxConcurrentThreads(path)).toBe(5);
      expect(getAgentsMaxThreads(path)).toBe(4);
      writeFileSync(path, "[agents]\nmax_concurrent_threads_per_session = 16\n\n[features.multi_agent_v2]\nenabled = false\nmax_concurrent_threads_per_session = 5\n");
      expect(await cmdV2(["keep-native-v1", "on"], { sync: syncStub, log: silentLog })).toBe(0);
      expect(getMaxConcurrentThreads(path)).toBe(5);
      expect(getAgentsMaxThreads(path)).toBe(4);
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
      removeTreeWithRetry(dirname(path));
      removeTreeWithRetry(ocxHome);
    }
  });

  test("mode switching v1 <-> v2-plaintext mirrors and cleans up the V2 limit key", async () => {
    const path = fixtureConfig("[agents]\nmax_concurrent_threads_per_session = 10\n");
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    const ocxHome = mkdtempSync(join(tmpdir(), "ocx-v1-v2pt-switch-"));
    process.env.CODEX_HOME = dirname(path);
    process.env.OPENCODEX_HOME = ocxHome;
    const config = { providers: [], multiAgentMode: "v1" } as never;
    saveConfig(config);
    const deps = { toggleCodexMultiAgentV2: () => {}, createManagementConvergeCodex: catalogConvergenceFactory() };
    const putReq = (body: unknown) => new Request("http://localhost/api/v2", {
      method: "PUT", headers: { Host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      const toPlaintext = await handleManagementAPI(
        putReq({ multiAgentMode: "v2-plaintext", plaintextAgentMessagesAcknowledged: true }),
        new URL("http://localhost/api/v2"), config, deps,
      );
      expect(toPlaintext?.status).toBe(200);
      expect(await toPlaintext?.json()).toMatchObject({ enabled: false, multiAgentMode: "v2-plaintext", maxConcurrentThreadsPerSession: 10 });
      expect(isMultiAgentV2Enabled(path)).toBe(false);
      expect(getAgentsMaxThreads(path)).toBe(10);
      expect(getMaxConcurrentThreads(path)).toBe(11);

      const backToV1 = await handleManagementAPI(putReq({ multiAgentMode: "v1" }), new URL("http://localhost/api/v2"), config, deps);
      expect(backToV1?.status).toBe(200);
      expect(await backToV1?.json()).toMatchObject({ enabled: false, multiAgentMode: "v1", maxConcurrentThreadsPerSession: 10 });
      expect(getAgentsMaxThreads(path)).toBe(10);
      expect(getMaxConcurrentThreads(path)).toBe(null);

      const syncStub = async () => ({ status: "applied", ok: true, added: 0, catalogPath: null, catalogExists: true, catalogWritten: false, cacheSynced: false, message: "fixture" });
      const silentLog = { log: () => {}, error: () => {} };
      expect(await cmdV2(["mode", "v2-plaintext", "--acknowledge-plaintext-agent-messages"], { sync: syncStub, log: silentLog })).toBe(0);
      expect(getAgentsMaxThreads(path)).toBe(10);
      expect(getMaxConcurrentThreads(path)).toBe(11);

      expect(await cmdV2(["mode", "default"], { sync: syncStub, log: silentLog })).toBe(0);
      expect(getAgentsMaxThreads(path)).toBe(10);
      expect(getMaxConcurrentThreads(path)).toBe(null);
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
      removeTreeWithRetry(dirname(path));
      removeTreeWithRetry(ocxHome);
    }
  });

  test("per-model v2 pins mirror and clean up the V2 limit key with global flag off", async () => {
    const path = fixtureConfig("[agents]\nmax_concurrent_threads_per_session = 7\n");
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    const ocxHome = mkdtempSync(join(tmpdir(), "ocx-model-pin-limit-"));
    process.env.CODEX_HOME = dirname(path);
    process.env.OPENCODEX_HOME = ocxHome;
    const config = { providers: [], multiAgentMode: "v1" } as never;
    saveConfig(config);
    const deps = { toggleCodexMultiAgentV2: () => {}, createManagementConvergeCodex: catalogConvergenceFactory() };
    const putReq = (body: unknown) => new Request("http://localhost/api/v2", {
      method: "PUT", headers: { Host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      const addPin = await handleManagementAPI(
        putReq({ multiAgentModeByModel: { "xai/grok-4.7": "v2" } }),
        new URL("http://localhost/api/v2"), config, deps,
      );
      expect(addPin?.status).toBe(200);
      expect(isMultiAgentV2Enabled(path)).toBe(false);
      expect(getAgentsMaxThreads(path)).toBe(7);
      expect(getMaxConcurrentThreads(path)).toBe(8);

      const updateLimit = await handleManagementAPI(
        putReq({ maxConcurrentThreadsPerSession: 5 }),
        new URL("http://localhost/api/v2"), config, deps,
      );
      expect(updateLimit?.status).toBe(200);
      expect(getAgentsMaxThreads(path)).toBe(5);
      expect(getMaxConcurrentThreads(path)).toBe(6);

      const removePin = await handleManagementAPI(
        putReq({ multiAgentModeByModel: { "xai/grok-4.7": null } }),
        new URL("http://localhost/api/v2"), config, deps,
      );
      expect(removePin?.status).toBe(200);
      expect(getAgentsMaxThreads(path)).toBe(5);
      expect(getMaxConcurrentThreads(path)).toBe(null);

      const syncStub = async () => ({ status: "applied", ok: true, added: 0, catalogPath: null, catalogExists: true, catalogWritten: false, cacheSynced: false, message: "fixture" });
      const silentLog = { log: () => {}, error: () => {} };
      expect(await cmdV2(["model-mode", "xai/grok-4.7", "v2"], { sync: syncStub, log: silentLog })).toBe(0);
      expect(getAgentsMaxThreads(path)).toBe(5);
      expect(getMaxConcurrentThreads(path)).toBe(6);

      expect(await cmdV2(["model-mode", "xai/grok-4.7", "default"], { sync: syncStub, log: silentLog })).toBe(0);
      expect(getAgentsMaxThreads(path)).toBe(5);
      expect(getMaxConcurrentThreads(path)).toBe(null);
    } finally {
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
      removeTreeWithRetry(dirname(path));
      removeTreeWithRetry(ocxHome);
    }
  });

  test("prepareInjectedV1SurfaceReconcile preserves the V2 limit in v2-plaintext and removes it in v1", async () => {
    const oldCodexHome = process.env.CODEX_HOME;
    const oldOcxHome = process.env.OPENCODEX_HOME;
    const flip = (path: string) => (enabled: boolean) => {
      writeFileSync(path, readFileSync(path, "utf8").replace(/^enabled\s*=\s*(?:true|false)$/m, `enabled = ${enabled}`));
    };
    const dirs: string[] = [];
    try {
      for (const mode of ["v2-plaintext", "v1"] as const) {
        const path = fixtureConfig("[features.multi_agent_v2]\nenabled = true\nmax_concurrent_threads_per_session = 17\n");
        const ocxHome = mkdtempSync(join(tmpdir(), `ocx-reconcile-${mode}-`));
        dirs.push(dirname(path), ocxHome);
        process.env.CODEX_HOME = dirname(path);
        process.env.OPENCODEX_HOME = ocxHome;
        setCodexMultiAgentV2ToggleForTests(flip(path));
        const reconcile = await prepareInjectedV1SurfaceReconcile({ multiAgentMode: mode }, {});
        expect(reconcile).not.toBe(null);
        expect(await reconcile!.admit()).toBe(true);
        try {
          const outcome = reconcile!.run();
          expect(outcome.ok).toBe(true);
        } finally {
          reconcile!.release();
        }
        expect(isMultiAgentV2Enabled(path)).toBe(false);
        expect(getAgentsMaxThreads(path)).toBe(16);
        expect(getMaxConcurrentThreads(path)).toBe(mode === "v2-plaintext" ? 17 : null);
      }
    } finally {
      setCodexMultiAgentV2ToggleForTests(undefined);
      if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
      if (oldOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcxHome;
      for (const dir of dirs) removeTreeWithRetry(dir);
    }
  });

});

describe("a comment on the line after the v2 limit stays put", () => {
  const INLINE = "[features]\nmulti_agent_v2 = { enabled = true, max_concurrent_threads_per_session = 4 }\n";
  const TABLE = "[features.multi_agent_v2]\nenabled = true\nmax_concurrent_threads_per_session = 4\n";
  const NEXT_LINE = "# belongs to the next key\ntool_search = true\n";
  const flip = (path: string) => (enabled: boolean) => {
    writeFileSync(path, readFileSync(path, "utf8").replace(/^enabled\s*=\s*(?:true|false)$/m, `enabled = ${enabled}`));
  };

  for (const [form, limitLines] of [["inline", INLINE], ["table", TABLE]] as const) {
    for (const [spacing, config] of [
      ["LF", `${limitLines}${NEXT_LINE}`],
      ["LF after a blank line", `${limitLines}\n${NEXT_LINE}`],
      ["CRLF", `${limitLines}${NEXT_LINE}`.replace(/\n/g, "\r\n")],
    ] as const) {
      test(`${form}, ${spacing}: a same-value save is a byte-identical no-op`, () => {
        const path = fixtureConfig(config);
        for (let save = 0; save < 2; save++) {
          expect(transitionMultiAgentV2(true, () => {}, { configPath: path, threadLimit: 4 }))
            .toEqual({ ok: true, changed: false, threadLimit: 4 });
          expect(readFileSync(path, "utf8")).toBe(config);
        }
      });
    }
  }

  test("the limit's own trailing comment is still carried across a backend switch", () => {
    const path = fixtureConfig(`${TABLE.replace("= 4\n", "= 4 # tuned\n")}${NEXT_LINE}`);
    expect(transitionMultiAgentV2(false, flip(path), { configPath: path }).ok).toBe(true);
    const written = readFileSync(path, "utf8");
    expect(written).toContain("[agents]\nmax_concurrent_threads_per_session = 3 # tuned\n");
    expect(written.split("# belongs to the next key")).toHaveLength(2);
  });

  test("a next-line comment is not migrated onto the limit across a backend switch", () => {
    const path = fixtureConfig(`${TABLE}${NEXT_LINE}`);
    expect(transitionMultiAgentV2(false, flip(path), { configPath: path }).ok).toBe(true);
    const written = readFileSync(path, "utf8");
    expect(written).toContain("[agents]\nmax_concurrent_threads_per_session = 3\n");
    expect(written.split("# belongs to the next key")).toHaveLength(2);
  });
});
