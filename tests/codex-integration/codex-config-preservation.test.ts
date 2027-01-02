import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import {
  applyEol,
  setRootOpenaiBaseUrlForTarget,
  setRootRealtimeWsBaseUrl,
  stripInjectedOpenaiBaseUrl,
  stripInjectedRootWebSearch,
  removeProfileSection,
  ensureRootWebSearchDisabled, ensureFastModeFeature, stripOpencodexCatalogPath,
  updateRootModelCatalogPath,
  stripExistingModelProvider,
} from "../../src/codex/inject/config-toml";
import { extractOcxProviderTableBlock, stripOpencodexConfig } from "../../src/codex/inject/remove";
import { deriveCodexInjectionPlan } from "../../src/codex/inject/plan";
import { captureJournalConfigFields, restoreJournalConfigFields } from "../../src/codex/journal-config-restore";
import { transformManagedAgyTaskMcpServer } from "../../src/agy-delegation/subagent-bridge";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { rootSourceLines, sourceAssignment, sourceAssignmentSpan } from "../../src/codex/toml-source-lines";
import {
  hasInjectedOpenaiBaseUrl, OCX_ROUTING_MARKER_LINE, OCX_SECTION_MARKER,
  preserveAdvisorTableEol,
  stripJournaledOpenaiBaseUrl,
} from "../../src/codex/injected-marker";

const target = { baseUrl: "http://127.0.0.1:10100/v1", requiresAdmissionToken: false, tokenEnv: "OPENCODEX_API_AUTH_TOKEN" as const };
const userUrl = "https://fixture.invalid/v1";
const parse = (text: string) => Bun.TOML.parse(text.replace(/^\uFEFF/, ""));

describe("structural root ownership and multiline preservation", () => {
  function assertJournalReplacementPreservesAgyOwnership() {
    const fixture = mkdtempSync(join(tmpdir(), "ocx-agy-replacement-"));
    const codexHome = join(fixture, "codex");
    const ocxHome = join(fixture, "ocx");
    mkdirSync(codexHome);
    mkdirSync(ocxHome);
    try {
      const script = `
        const fs = require("node:fs");
        const path = require("node:path");
        const { writeJournal, markJournalInjectedState, journaledAgyTaskMcp } = require("./src/codex/journal");
        const { transformManagedAgyTaskMcpServer } = require("./src/agy-delegation/subagent-bridge");
        const { deriveCodexInjectionPlan } = require("./src/codex/inject/plan");
        const { getDefaultConfig } = require("./src/config/proxy-env");
        const file = path.join(process.env.CODEX_HOME, "config.toml");
        const base = 'model = "native"\\n';
        fs.writeFileSync(file, base);
        writeJournal();
        const managed = transformManagedAgyTaskMcpServer(base, true);
        const markerFree = managed.replace('# Managed by opencodex (agy-task MCP)\\n', '');
        const unowned = journaledAgyTaskMcp(true);
        const preserved = transformManagedAgyTaskMcpServer(markerFree, false, unowned);
        markJournalInjectedState(managed, null, { injectedAgyTaskMcp: true });
        markJournalInjectedState(base, null, { injectedAgyTaskMcp: false });
        fs.writeFileSync(file, markerFree);
        writeJournal({ currentStateIsNative: true, configContent: markerFree });
        const owned = journaledAgyTaskMcp(true);
        const plan = source => deriveCodexInjectionPlan(source, {
          config: { ...getDefaultConfig(), agyDelegation: { enabled: false } },
          routingTarget: { baseUrl: "http://127.0.0.1:10100/v1", requiresAdmissionToken: false, tokenEnv: "OPENCODEX_API_AUTH_TOKEN" },
          catalogPathOption: null, journalReadOnly: true,
        });
        const removed = plan(markerFree);
        const custom = plan(markerFree.replace('command = "ocx"', 'command = "my-server"'));
        console.log(JSON.stringify({ unowned, preserved, markerFree, owned, removed, custom }));
      `;
      const child = spawnSync(process.execPath, ["--no-env-file", "--eval", script], {
        cwd: repoRoot(), env: { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: "", OPENCODEX_HOME: ocxHome },
        encoding: "utf8", timeout: SPAWN_BUDGET_MS - 5_000,
      });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
      const result = JSON.parse(child.stdout);
      expect(result.unowned).toBe(false);
      expect(result.preserved).toBe(result.markerFree);
      expect(result.owned).toBe(true);
      expect(result.removed.kind).toBe("ok");
      expect(result.removed.baselineContent).not.toContain("[mcp_servers.opencodex_agy_task]");
      expect(result.custom.kind).toBe("ok");
      expect(result.custom.baselineContent).toContain('command = "my-server"');
    } finally {
      removeTreeWithRetry(fixture);
    }
  }

  test("injection preserves user edits and removes only journal-owned AGY settings", () => {
    assertJournalReplacementPreservesAgyOwnership();
    {
    const plan = (source: string, enabled: boolean) => {
      const result = deriveCodexInjectionPlan(source, {
        config: { ...getDefaultConfig(), agyDelegation: { enabled } },
        routingTarget: { ...target, requiresAdmissionToken: true },
        catalogPathOption: null, journalReadOnly: true,
      });
      if (result.kind !== "ok") throw new Error(result.message);
      expect(result.injectedAgyTaskMcp).toBe(enabled);
      return result.content;
    };
    const first = plan('model = "fixture-model"\n', true);
    const second = plan(first, true);
    expect(second).toContain("# Managed by opencodex (agy-task MCP)");
    expect(second.match(/\[mcp_servers\.opencodex_agy_task\]/g)).toHaveLength(1);
    expect(plan(second, false)).not.toContain("[mcp_servers.opencodex_agy_task]");
  }
    {
    const managed = deriveCodexInjectionPlan('model = "fixture-model"\n', {
      config: { ...getDefaultConfig(), agyDelegation: { enabled: true } },
      routingTarget: { ...target, requiresAdmissionToken: true },
      catalogPathOption: null, journalReadOnly: true,
    });
    if (managed.kind !== "ok") throw new Error(managed.message);
    const rewritten = `${managed.content.replace("# Managed by opencodex (agy-task MCP)\n", "")}\n[mcp_servers.other]\ncommand = "keep-me"\n`;
    const disabled = deriveCodexInjectionPlan(rewritten, {
      config: { ...getDefaultConfig(), agyDelegation: { enabled: false } },
      routingTarget: { ...target, requiresAdmissionToken: true },
      catalogPathOption: null, journalReadOnly: true,
    });
    if (disabled.kind !== "ok") throw new Error(disabled.message);
    expect(disabled.baselineContent).toContain("[mcp_servers.opencodex_agy_task]");
    expect(managed.injectedAgyTaskMcp).toBe(true);
    const restored = restoreJournalConfigFields(rewritten, managed.baselineContent, {
      injectedAgyTaskMcp: managed.injectedAgyTaskMcp,
      injectedConfigFields: captureJournalConfigFields(managed.content, { ...managed, injectedOpenaiBaseUrl: target.baseUrl }),
    });
    expect(restored).not.toBeNull();
    expect(restored).not.toContain("[mcp_servers.opencodex_agy_task]");
    expect(restored).toContain('[mcp_servers.other]\ncommand = "keep-me"');
    const edited = restoreJournalConfigFields(rewritten.replace('command = "ocx"', 'command = "custom"'), managed.baselineContent, {
      injectedAgyTaskMcp: true,
      injectedConfigFields: captureJournalConfigFields(managed.content, { ...managed, injectedOpenaiBaseUrl: target.baseUrl }),
    });
    expect(edited).toContain('[mcp_servers.opencodex_agy_task]\ncommand = "custom"');
  }
    {
    const managed = deriveCodexInjectionPlan('model = "fixture-model"\n', {
      config: { ...getDefaultConfig(), agyDelegation: { enabled: true } },
      routingTarget: { ...target, requiresAdmissionToken: true },
      catalogPathOption: null, journalReadOnly: true,
    });
    if (managed.kind !== "ok") throw new Error(managed.message);
    expect(managed.content).toContain("[mcp_servers.opencodex_agy_task]");
    const reinjected = deriveCodexInjectionPlan(managed.content, {
      config: { ...getDefaultConfig(), agyDelegation: { enabled: false } },
      routingTarget: { ...target, requiresAdmissionToken: true },
      catalogPathOption: null, journalReadOnly: true,
    });
    if (reinjected.kind !== "ok") throw new Error(reinjected.message);
    expect(reinjected.baselineContent).not.toContain("[mcp_servers.opencodex_agy_task]");

    const operatorOwned = '[mcp_servers.opencodex_agy_task]\ncommand = "operator-command"\n';
    const userPlan = deriveCodexInjectionPlan(operatorOwned, {
      config: { ...getDefaultConfig(), agyDelegation: { enabled: true } },
      routingTarget: { ...target, requiresAdmissionToken: true },
      catalogPathOption: null, journalReadOnly: true,
    });
    if (userPlan.kind !== "ok") throw new Error(userPlan.message);
    expect(userPlan.baselineContent).toContain(operatorOwned);
  }
    {
    const managed = deriveCodexInjectionPlan('model = "fixture-model"\n', {
      config: { ...getDefaultConfig(), agyDelegation: { enabled: true } },
      routingTarget: { ...target, requiresAdmissionToken: true },
      catalogPathOption: null, journalReadOnly: true,
    });
    if (managed.kind !== "ok") throw new Error(managed.message);
    const edits: Array<[source: string, retained: string]> = [
      [managed.content.replace('command = "ocx"', 'command = "operator-command"'), 'command = "operator-command"'],
      [managed.content.replace('args = ["agy-task", "mcp"]', 'args = ["operator-task", "mcp"]'), 'args = ["operator-task", "mcp"]'],
      [managed.content.replace('args = ["agy-task", "mcp"]', 'args = ["agy-task", "mcp"]\nenv = { OPERATOR_SETTING = "keep" }'), 'env = { OPERATOR_SETTING = "keep" }'],
    ];

    for (const [edited, retained] of edits) {
      for (const source of [edited, edited.replace("# Managed by opencodex (agy-task MCP)\n", "")]) {
        expect(transformManagedAgyTaskMcpServer(source, false, true)).toBe(source);
        const reinjected = deriveCodexInjectionPlan(source, {
          config: { ...getDefaultConfig(), agyDelegation: { enabled: true } },
          routingTarget: { ...target, requiresAdmissionToken: true },
          catalogPathOption: null, journalReadOnly: true,
        });
        if (reinjected.kind !== "ok") throw new Error(reinjected.message);
        expect(reinjected.baselineContent).toContain(retained);
        expect(reinjected.content).toContain(retained);
        expect(reinjected.injectedAgyTaskMcp).toBe(false);
      }
    }
  }
  }, SPAWN_BUDGET_MS);

  test("rewrites and strips the legacy Windows sibling across case and separator differences", () => {
    const owner = { configPath: "C:/fixture/Codex/config.toml" };
    const content = "model_catalog_json = 'c:\\fixture/CODEX\\OPENCODEX-CATALOG.JSON'\n";
    expect(updateRootModelCatalogPath(content, "opencodex-catalog.json", owner).content)
      .toBe('model_catalog_json = "opencodex-catalog.json"\n');
    expect(stripOpencodexCatalogPath(content, owner)).toBe("");
  });

  test("preserves a foreign same-named catalog and strips only a journaled external path", () => {
    const configPath = "C:/fixture/Codex/config.toml";
    const content = 'model_catalog_json = "elsewhere/opencodex-catalog.json" # user setting\n';
    expect(updateRootModelCatalogPath(content, "opencodex-catalog.json", { configPath }).content).toBe(content);
    expect(stripOpencodexCatalogPath(content, { configPath })).toBe(content);
    const owner = { configPath, journaledPath: "c:/fixture/codex/ELSEWHERE/opencodex-catalog.json" };
    expect(stripOpencodexCatalogPath(content, owner)).toBe("");
  });

  test.each(["openai_base_url", '"openai_base_url"', "'openai_base_url'", '"openai_base_\\u0075rl"'])("user marker quotations never own the root URL (%s)", key => {
    const content = `# user quote: ${OCX_ROUTING_MARKER_LINE}\n${key} = "${userUrl}"\nmodel = "user/model"\n`;
    expect(hasInjectedOpenaiBaseUrl(content)).toBe(false);
    expect(stripInjectedOpenaiBaseUrl(content)).toBe(content);
    expect(parse(stripOpencodexConfig(content))).toEqual(parse(content));
    expect(setRootOpenaiBaseUrlForTarget(content, target)).toEqual({ content, keptUserBaseUrl: true });
  });

  test.each([OCX_SECTION_MARKER, OCX_ROUTING_MARKER_LINE])("exact adjacent markers own quoted root keys (%s)", marker => {
    const content = `${marker}\n"openai_base_url" = "${target.baseUrl}"\n${marker}\n'experimental_realtime_ws_base_url' = "${target.baseUrl}"\nmodel = "fixture-model"\n`;
    expect(hasInjectedOpenaiBaseUrl(content)).toBe(true);
    expect(stripInjectedOpenaiBaseUrl(content)).toBe('model = "fixture-model"\n');
  });

  test("journal value evidence removes its own URL but preserves a user marker quotation", () => {
    const comment = `# user quote: ${OCX_ROUTING_MARKER_LINE}\n`;
    const content = `${comment}"openai_base_url" = "${target.baseUrl}"\nmodel = "fixture-model"\n`;
    expect(stripJournaledOpenaiBaseUrl(content, target.baseUrl)).toBe(comment + 'model = "fixture-model"\n');
    expect(stripJournaledOpenaiBaseUrl(content, userUrl)).toBe(content);
  });

  test("an exact marker above a different root setting remains user data", () => {
    const content = `${OCX_ROUTING_MARKER_LINE}\nmodel = "fixture-model"\nopenai_base_url = "${userUrl}"\n`;
    expect(stripInjectedOpenaiBaseUrl(content)).toBe(content);
    expect(hasInjectedOpenaiBaseUrl(content)).toBe(false);
  });

  const variants = ["\n", "\r\n"].flatMap(eol => ["", "\uFEFF"].flatMap(bom =>
    ['"""', "'''"].map(delimiter => ({ eol, bom, delimiter }))));
  test.each(variants)("actual multiline web-search assignments survive an Off/On rollback (%j)", ({ eol, bom, delimiter }) => {
    const assignment = `  'web_search' = ${delimiter}\nlive${delimiter} # user mode`.replaceAll("\n", eol);
    const content = bom + assignment + eol + `model = "fixture-model"${eol}[user]${eol}value = "keep"${eol}`;
    const off = ensureRootWebSearchDisabled(content, true);
    expect(parse(off.content).web_search).toBe("disabled");
    expect(off.replacedUserLine).toBe(assignment);
    const journal = { injectedValue: off.wroteValue, replacedUserLine: off.replacedUserLine };
    expect(ensureRootWebSearchDisabled(off.content, true, journal).replacedUserLine).toBe(assignment);
    const on = ensureRootWebSearchDisabled(off.content, false, journal).content;
    expect(parse(on)).toEqual(parse(content));
    expect(on).toContain(assignment);
    expect(on.startsWith(bom)).toBe(true);
  });

  test.each(variants)("actual multiline provider assignments are removed as complete spans (%j)", ({ eol, bom, delimiter }) => {
    const content = bom + `"model_provider" = ${delimiter}\nopenai${delimiter}\nmodel = "fixture-model"\n[user]\nvalue = "keep"\n`.replaceAll("\n", eol);
    expect(parse(stripExistingModelProvider(content))).toEqual({ model: "fixture-model", user: { value: "keep" } });
    for (const requiresAdmissionToken of [false, true]) {
      const plan = deriveCodexInjectionPlan(content, { config: undefined, routingTarget: { ...target, requiresAdmissionToken }, catalogPathOption: null, journalReadOnly: true });
      expect(plan.kind).toBe("ok");
      if (plan.kind !== "ok") throw new Error(plan.message);
      expect(parse(plan.content).user).toEqual({ value: "keep" });
      expect(parse(plan.baselineContent)).toEqual(parse(content));
    }
  });

  test.each(['"""', "'''"])("journal value evidence strips a complete marker-less multiline value (%s)", delimiter => {
    const content = `web_search = ${delimiter}\ndisabled${delimiter}\nmodel = "fixture-model"\n`;
    expect(stripInjectedRootWebSearch(content)).toBe(content);
    expect(stripInjectedRootWebSearch(content, "disabled")).toBe('model = "fixture-model"\n');
    expect(stripInjectedRootWebSearch(content, "live")).toBe(content);
    const spaced = content.replace("disabled", " disabled ");
    expect(stripInjectedRootWebSearch(spaced, "disabled")).toBe(spaced);
    const child = `[user]\nmodel_provider = ${delimiter}\nexternal${delimiter}\n`;
    expect(stripExistingModelProvider(child)).toBe(child);
    const owned = child.replace("external", "opencodex");
    expect(parse(stripOpencodexConfig(owned))).toEqual({ user: {} });
  });

  test("injection keeps a user's multiline root context-window collection byte for byte", () => {
    const content = 'model_context_window = [\n1,\n2\n]\nmodel = "fixture-model"\n';
    const plan = deriveCodexInjectionPlan(content, { config: undefined, routingTarget: target, catalogPathOption: null, journalReadOnly: true });
    if (plan.kind !== "ok") throw new Error(plan.message);
    expect(plan.content).toContain('model_context_window = [\n1,\n2\n]\n');
    expect(parse(plan.content).model_context_window).toEqual([1, 2]);
  });

  test("removing a preceding OpenCodex provider table preserves the Advisor block", () => {
    const provider = `${OCX_ROUTING_MARKER_LINE}\n[model_providers.opencodex]\nname = "OpenCodex"\nbase_url = "${target.baseUrl}"\n`;
    const marker = "# ocx-managed:advisor-codex-mcp:v1";
    const advisor = `${marker} 0 ${"a".repeat(64)}\n[mcp_servers."opencodex-advisor"]\ncommand = "fixture"\n${marker} end\n`;
    const content = provider + advisor;
    expect(extractOcxProviderTableBlock(content)).toBe(provider);
    expect(stripOpencodexConfig(content)).toBe(advisor);
    const plan = deriveCodexInjectionPlan(content, { config: undefined, routingTarget: target, catalogPathOption: null, journalReadOnly: true });
    if (plan.kind !== "ok") throw new Error(plan.message);
    expect(plan.content).toContain(advisor);
  });

  test("preserves an actual Advisor registration through mixed-EOL routing writes and removal", () => {
    const fixture = mkdtempSync(join(tmpdir(), "ocx-advisor-routing-"));
    const codexHome = join(fixture, "codex");
    const ocxHome = join(fixture, "opencodex");
    mkdirSync(codexHome);
    mkdirSync(ocxHome);
    const script = `
      import assert from "node:assert/strict";
      import { readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { injectCodexConfig, removeCodexConfig } from "./src/codex/inject";
      import { previewRemovedCodexConfig, retainOcxProviderTableOnDisk } from "./src/codex/inject/remove";
      import { inspectCodexAdvisorRegistration, syncCodexAdvisorRegistration } from "./src/advisor/codex-mcp-config";
      const path = join(process.env.CODEX_HOME, "config.toml");
      const owner = process.env.OPENCODEX_HOME;
      const name = "opencodex-advisor";
      const initial = 'model = "fixture-model"\\r\\n';
      const read = () => readFileSync(path, "utf8");
      writeFileSync(path, initial);
      assert.deepEqual(syncCodexAdvisorRegistration(path, name, owner, { command: "fixture", args: [], env: {} }), { ok: true, changed: true });
      const block = read().slice(initial.length);
      const comments = Array.from({ length: 16 }, (_, index) => "# operator comment " + index + "\\n").join("");
      writeFileSync(path, comments + read());
      const assertOwned = () => {
        assert.equal(inspectCodexAdvisorRegistration(path, name, owner).registrationOwner, "opencodex");
        assert.ok(read().includes(block));
        assert.ok(read().startsWith(comments));
      };
      assertOwned();
      const routed = await injectCodexConfig(10100);
      assert.equal(routed.success, true, routed.message);
      assert.equal(Bun.TOML.parse(read()).openai_base_url, "http://127.0.0.1:10100/v1");
      assertOwned();
      const preview = previewRemovedCodexConfig(read(), "refuse-on-any");
      const removed = removeCodexConfig();
      assert.equal(removed.success, true, removed.message);
      assert.equal(read(), preview.content);
      assert.equal(Bun.TOML.parse(read()).openai_base_url, undefined);
      assertOwned();
      const provider = '[model_providers.opencodex]\\nname = "OpenCodex"\\nbase_url = "http://127.0.0.1:10100/v1"\\n';
      assert.ok(retainOcxProviderTableOnDisk(provider));
      assert.equal(Bun.TOML.parse(read()).model_providers.opencodex.name, "OpenCodex");
      assertOwned();
      assert.deepEqual(syncCodexAdvisorRegistration(path, name, owner), { ok: true, changed: true });
      assert.equal(Bun.TOML.parse(read()).mcp_servers, undefined);
    `;
    try {
      const child = spawnSync(process.execPath, ["--no-env-file", "--eval", script], {
        cwd: repoRoot(),
        env: { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: "", OPENCODEX_HOME: ocxHome },
        encoding: "utf8",
        timeout: SPAWN_BUDGET_MS,
      });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
    } finally { removeTreeWithRetry(fixture); }
  }, SPAWN_BUDGET_MS);

  test("Advisor EOL preservation ignores lookalikes outside a complete structural block", () => {
    const marker = "# ocx-managed:advisor-codex-mcp:v1";
    const body = `${marker} 0 ${"a".repeat(64)}\r\n[mcp_servers."opencodex-advisor"]\r\ncommand = "fixture"\r\n`;
    for (const source of [body, `note = '''\r\n${body}${marker} end\r\n'''\r\n`]) {
      const normalized = applyEol(source, "\n");
      expect(preserveAdvisorTableEol(normalized, source)).toBe(normalized);
    }
  });

  test.each([
    "9007199254740992", "+9007199254740992", "-9007199254740992",
    "9223372036854775807", "-9223372036854775808", "9_223_372_036_854_775_807",
    "-9_223_372_036_854_775_808", "0x7fff_ffff_ffff_ffff", "0o777777777777777777777",
    "0b111111111111111111111111111111111111111111111111111111111111111",
  ])("value-free spans accept a complete signed 64-bit integer (%s)", numeric => {
    for (const eol of ["\n", "\r\n"]) for (const bom of ["", "\uFEFF"]) {
      const neighbor = `model = "fixture-model"${eol}# user comment${eol}[child]${eol}value = "keep"${eol}`;
      const key = numeric === "9007199254740992" || numeric === "9223372036854775807"
        ? "model_context_window" : "'model_context_window'";
      const assignment = `  ${key} = ${numeric} # fixture integer`;
      const content = bom + assignment + eol + neighbor;
      const source = rootSourceLines(content);
      expect(sourceAssignment(source.lines, 0, source.rootEnd)).toBeNull();
      expect(sourceAssignmentSpan(source.lines, 0, source.rootEnd)?.text).toBe(assignment);
      expect(stripExistingModelProvider(content.replace("model_context_window", "model_provider"))).toBe(bom + neighbor);
      const webSearch = content.replace("model_context_window", "web_search");
      const off = ensureRootWebSearchDisabled(webSearch, true);
      expect(off.replacedUserLine).toBe(assignment.replace("model_context_window", "web_search"));
      const journal = { injectedValue: off.wroteValue, replacedUserLine: off.replacedUserLine };
      expect(ensureRootWebSearchDisabled(off.content, false, journal).content).toContain(off.replacedUserLine!);
      const child = bom + neighbor + `model_provider = ${numeric}${eol}`;
      expect(stripExistingModelProvider(child)).toBe(child);
    }
  });

  test.each([
    "9223372036854775808", "-9223372036854775809", "0x8000000000000000",
    "0o1000000000000000000000", "+0x7fffffffffffffff", "-0x7fffffffffffffff",
    "09007199254740992", "9__007199254740992", "9007199254740992_", "_9007199254740992",
    "9007199254740992 garbage", "9007199254740992 1", "9007199254740992 # invalid\u0001comment",
    "[9007199254740992", '"""unclosed', "'''unclosed", "", "0x", "0b2",
  ])("value-free removal rejects invalid or incomplete integer assignments (%s)", value => {
    const content = `model_context_window = ${value}\nmodel = "fixture-model"\n`;
    expect(() => stripExistingModelProvider(content.replace("model_context_window", "model_provider"))).toThrow();
    expect(() => ensureRootWebSearchDisabled(content.replace("model_context_window", "web_search"), true)).toThrow();
  });
  test.each(variants)("restore and injection preserve opaque multiline bytes (%j)", ({ eol, bom, delimiter }) => {
    const value = `a\n${OCX_ROUTING_MARKER_LINE}\n\n\nb\n# user quote: ${OCX_SECTION_MARKER}\nopenai_base_url = "https://data.invalid/v1"\n[profiles.opencodex]\n[not_a_table]\nmodel_provider = "opencodex"\nservice_tier = "priority"\n${OCX_ROUTING_MARKER_LINE}\nweb_search = "disabled"\nz`;
    const content = bom + `instructions = ${delimiter}${value}${delimiter}\n"openai_base_url" = "${userUrl}"\n'web_search' = "live"\n[child]\nnote = ${delimiter}first\n\n\nlast${delimiter}\n[child.headers]\n"x-fixture" = "keep"\n`.replaceAll("\n", eol);
    expect(stripInjectedOpenaiBaseUrl(content)).toBe(content);
    expect(stripInjectedRootWebSearch(content)).toBe(content);
    expect(removeProfileSection(content)).toBe(content);
    expect(hasInjectedOpenaiBaseUrl(content)).toBe(false);
    expect(setRootOpenaiBaseUrlForTarget(content, target)).toEqual({ content, keptUserBaseUrl: true });
    expect(setRootRealtimeWsBaseUrl(content, target).content).toBe(content);
    expect(parse(stripOpencodexConfig(content))).toEqual(parse(content));
    const plan = deriveCodexInjectionPlan(content, { config: undefined, routingTarget: target, catalogPathOption: null, journalReadOnly: true });
    expect(plan.kind).toBe("ok");
    if (plan.kind !== "ok") throw new Error(plan.message);
    const next = parse(plan.content);
    const original = parse(content);
    expect(next.instructions).toBe(original.instructions);
    expect(next.child).toEqual(original.child);
    expect(next.openai_base_url).toBe(userUrl);
    expect(next.web_search).toBe("live");
    expect(plan.content.startsWith(bom)).toBe(true);
  });

  test.each(["\n", "\r\n"])("structural whitespace cleanup leaves multiline blank lines and child tables intact (%j)", eol => {
    const content = `# user comment\n\n\n\nmodel = "fixture-model"\n[child]\nbasic = """a\n\n\nb"""\nliteral = '''c\n\n\nd'''\n[child.headers]\n"x-fixture" = "keep"\n\n\n`.replaceAll("\n", eol);
    const result = stripOpencodexConfig(content);
    expect(parse(result)).toEqual(parse(content));
    expect(result).toContain(`a${eol}${eol}${eol}b`);
    expect(result).toContain(`c${eol}${eol}${eol}d`);
    expect(result).toContain('[child.headers]');
  });

  test.each([
    { name: "strip catalog", transform: stripOpencodexCatalogPath },
    { name: "set catalog", transform: (content: string) => updateRootModelCatalogPath(content, "fixture-catalog.json").content },
    { name: "feature toggle", transform: (content: string) => ensureFastModeFeature(content, true) },
    { name: "web-search toggle", transform: (content: string) => ensureRootWebSearchDisabled(content, true).content },
  ])("key-shaped string data remains opaque (%j)", ({ transform }) => {
    for (const { eol, bom, delimiter } of variants) {
      const content = bom + `instructions = ${delimiter}a\nmodel_catalog_json = "opencodex-catalog.json"\n[features]\nfast_mode = false\nweb_search = "live"\nz${delimiter}\n[child]\nvalue = "keep"\n`.replaceAll("\n", eol);
      const result = transform(content);
      expect(parse(result).instructions).toBe(parse(content).instructions);
      expect(parse(result).child).toEqual(parse(content).child);
      expect(result.startsWith(bom)).toBe(true);
      if (eol === "\r\n") expect(result.replaceAll("\r\n", "")).not.toContain("\n");
    }
  });

  test("provider-shaped string data cannot own a user's routed root model", () => {
    const content = 'instructions = """a\nmodel_provider = "opencodex"\nz"""\nmodel = "user/model"\n';
    expect(parse(stripOpencodexConfig(content))).toEqual(parse(content));
  });

  test.each(['["features"]', "['features']", '["f\\u0065atures"]'])("real quoted feature keys are updated outside opaque values (%s)", header => {
    const content = `\uFEFF${header}\r\nnote = '''a\r\nfast_mode = false\r\n\r\n\r\nb'''\r\n'fast_mode' = false\r\n[features.child]\r\nfast_mode = false\r\n`;
    const result = ensureFastModeFeature(content, true);
    const original = parse(content);
    const next = parse(result);
    expect((next.features as Record<string, unknown>).fast_mode).toBe(true);
    expect((next.features as Record<string, unknown>).note).toBe((original.features as Record<string, unknown>).note);
    expect((next.features as Record<string, unknown>).child).toEqual((original.features as Record<string, unknown>).child);
    expect(result.startsWith("\uFEFF")).toBe(true);
    expect(result.replaceAll("\r\n", "")).not.toContain("\n");
  });

  test("owned marker adjacency does not overwrite an incomplete single-line view of a multiline URL", () => {
    const content = `${OCX_ROUTING_MARKER_LINE}\nopenai_base_url = """https://fixture.invalid/v1"""\ninstructions = """a\\\n   \n   b"""\n`;
    const multiline = content.replace('"""https://fixture.invalid/v1"""', '"""\nhttps://fixture.invalid/v1\n"""');
    expect(stripInjectedOpenaiBaseUrl(multiline)).toBe(multiline);
    expect(setRootOpenaiBaseUrlForTarget(multiline, target)).toEqual({ content: multiline, keptUserBaseUrl: true });
    expect(parse(stripOpencodexConfig(multiline))).toEqual(parse(multiline));
  });

  test.each(['"""', "'''"])("artifact failure rollback and journal fallback preserve actual multiline settings (%s)", delimiter => {
    const fixture = mkdtempSync(join(tmpdir(), "ocx-managed-span-"));
    const codexHome = join(fixture, "codex");
    const ocxHome = join(fixture, "opencodex");
    mkdirSync(codexHome);
    mkdirSync(ocxHome);
    const assignment = `  'web_search' = ${delimiter}\nlive${delimiter} # user mode`;
    const native = `${assignment}\nmodel_provider = ${delimiter}\nopenai${delimiter}\nmodel = "fixture-model"\n[user]\nvalue = "keep"\n`;
    writeFileSync(join(codexHome, "config.toml"), native);
    const script = `
      import assert from "node:assert/strict";
      import { readFileSync, appendFileSync, existsSync } from "node:fs";
      import { createHash } from "node:crypto";
      import { join } from "node:path";
      import { injectCodexConfig, restoreNativeCodex, setHistoryArtifactStageForTests } from "./src/codex/inject";
      const configPath = join(process.env.CODEX_HOME, "config.toml");
      const profilePath = join(process.env.CODEX_HOME, "opencodex.config.toml");
      const journalPath = join(process.env.CODEX_HOME, "opencodex-journal.json");
      const original = readFileSync(configPath, "utf8");
      const hash = text => createHash("sha256").update(text).digest("hex");
      let hit = false;
      setHistoryArtifactStageForTests(stage => {
        if (stage === "after-config") { hit = true; throw new Error("synthetic artifact failure"); }
      });
      let failed;
      try { failed = await injectCodexConfig(10100, { webSearchSidecar: { enabled: false } }); }
      catch (error) { assert.match(String(error), /synthetic artifact failure/); }
      assert.equal(hit, true);
      assert.notEqual(failed?.success, true);
      assert.equal(readFileSync(configPath, "utf8"), original);
      assert.equal(existsSync(profilePath), false);
      assert.equal(existsSync(journalPath), false);
      setHistoryArtifactStageForTests(undefined);
      const injected = await injectCodexConfig(10100, { webSearchSidecar: { enabled: false } });
      assert.equal(injected.success, true);
      const firstJournal = JSON.parse(readFileSync(journalPath, "utf8"));
      assert.equal(firstJournal.replacedRootWebSearch, process.env.TEST_ORIGINAL_WEB_SEARCH);
      assert.equal(firstJournal.injectedConfigHash, hash(readFileSync(configPath, "utf8")));
      const exact = restoreNativeCodex({ skipHistory: true, removeProviderTable: true });
      assert.equal(exact.success, true);
      assert.equal(exact.artifacts.config.action, "journal-restored");
      assert.equal(readFileSync(configPath, "utf8"), original);
      const reinjected = await injectCodexConfig(10100, { webSearchSidecar: { enabled: false } });
      assert.equal(reinjected.success, true);
      const journal = JSON.parse(readFileSync(journalPath, "utf8"));
      assert.equal(journal.replacedRootWebSearch, process.env.TEST_ORIGINAL_WEB_SEARCH);
      assert.equal(journal.injectedConfigHash, hash(readFileSync(configPath, "utf8")));
      appendFileSync(configPath, '\\n[user_edit]\\nvalue = "keep edit"\\n');
      assert.notEqual(journal.injectedConfigHash, hash(readFileSync(configPath, "utf8")));
      const fallback = restoreNativeCodex({ skipHistory: true, removeProviderTable: true });
      assert.equal(fallback.success, true);
      assert.equal(fallback.artifacts.config.action, "owned-fields-stripped");
      const after = readFileSync(configPath, "utf8");
      const parsed = Bun.TOML.parse(after);
      assert.equal(parsed.web_search, "live");
      assert.deepEqual(parsed.user, { value: "keep" });
      assert.deepEqual(parsed.user_edit, { value: "keep edit" });
      assert.ok(after.includes(process.env.TEST_ORIGINAL_WEB_SEARCH));
      console.log(JSON.stringify({ rollback: true, exact: true, fallback: true }));
    `;
    try {
      const child = spawnSync(process.execPath, ["--no-env-file", "--eval", script], {
        cwd: repoRoot(), env: { ...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: "", OPENCODEX_HOME: ocxHome, TEST_ORIGINAL_WEB_SEARCH: assignment },
        encoding: "utf8", timeout: SPAWN_BUDGET_MS,
      });
      expect(child.status, child.error?.message ?? child.stderr).toBe(0);
      expect(JSON.parse(child.stdout.trim())).toEqual({ rollback: true, exact: true, fallback: true });
    } finally { removeTreeWithRetry(fixture); }
  }, SPAWN_BUDGET_MS);
});
