import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADVISOR_MCP_SERVER_NAME,
  advisorHookCommand,
  buildNoticeHookScript,
  inspectAdvisorMcpClientStatus,
  mountAdvisorMcpForClient,
  shellQuote,
  syncAdvisorMcpClients,
  unmountAdvisorMcpForClient,
} from "../../src/advisor/client-mcp";
import { consultAdvisor } from "../../src/advisor/consult";
import { codexAdvisorPaths, syncCodexAdvisorRegistration } from "../../src/advisor/codex-mcp-config";
import { createAdvisorTaskBudget } from "../../src/advisor/budget";
import { callAdvisorConsultApi } from "../../src/advisor/mcp-server";
import { loadWorkBuddySessionMessages, runExternalAdvisorConsult } from "../../src/advisor/external-consult";
import { resolveAdvisorSettings } from "../../src/advisor/settings";
import { withConfigWriteLock } from "../../src/codex/config-write-lock";
import * as codexHomeResolver from "../../src/codex/home";
import * as codexConfigReader from "../../src/codex/inject/bounded-config-reader";
import { parseTomlWithWideIntegers } from "../../src/codex/toml-source-lines";
import * as configPaths from "../../src/config/paths";
import { configPathOwnership, initializeConfigOwnership, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { ensureFastModeFeature, removeProfileSection, setRootOpenaiBaseUrl } from "../../src/codex/inject/config-toml";
import type { OcxConfig } from "../../src/types";
import { parseRequest } from "../../src/responses/parser";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) removeTreeWithRetry(home); });
function tempHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  homes.push(home);
  return home;
}

describe("Advisor client MCP safety", () => {
  test("Codex edits a linked config under its target lock and launches in the client home", () => {
    const home = tempHome("ocx-advisor-codex-link-");
    const codexHome = join(home, ".codex");
    const dotfiles = join(home, "dotfiles");
    mkdirSync(codexHome);
    mkdirSync(dotfiles);
    const target = join(dotfiles, "codex-settings.toml");
    const config = join(codexHome, "config.toml");
    const original = '\ufeff# operator settings\r\nmodel = "fixture"';
    writeFileSync(target, original);
    symlinkSync(target, config, "file");
    const link = readlinkSync(config);
    const options = { homeDir: home, execPath: "fixture", isStandaloneExecutable: true };

    expect(withConfigWriteLock(target, () => mountAdvisorMcpForClient("codex", options))).toMatchObject({
      ok: true, value: { ok: false, changed: false },
    });
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({
      ok: true, changed: true, status: { registrationOwner: "opencodex" },
    });
    expect(readlinkSync(config)).toBe(link);
    expect(Bun.TOML.parse(readFileSync(target, "utf8").slice(1))).toMatchObject({
      model: "fixture", mcp_servers: { [ADVISOR_MCP_SERVER_NAME]: { cwd: realpathSync.native(codexHome) } },
    });
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: false });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readlinkSync(config)).toBe(link);
    expect(readFileSync(target, "utf8")).toBe(original);
  });

  test("Codex preserves literal replacement characters and rejects malformed UTF-8 bytes", () => {
    const home = tempHome("ocx-advisor-codex-utf8-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home };
    const original = Buffer.from('\ufeff# \ufffd\r\nmodel = "\ufffd"');
    writeFileSync(path, original);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true, status: { registrationOwner: "opencodex" } });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path)).toEqual(original);
    const malformed = Buffer.concat([original, Buffer.from([0x20, 0x23, 0x20, 0xff])]);
    writeFileSync(path, malformed);
    expect(inspectAdvisorMcpClientStatus("codex", {}, options).trustStatus).toBe("action_required");
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: false, changed: false, error: expect.stringContaining("UTF-8") });
    expect(readFileSync(path)).toEqual(malformed);
  });

  test("Codex keeps signed i64 values distinct from strings and numbers across a managed edit", () => {
    const home = tempHome("ocx-advisor-codex-wide-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home };
    const original = [
      'model_context_window = 9223372036854775807',
      'nested = [',
      '  { cap = 0x7fff_ffff_ffff_fffe, label = "9223372036854775807", enabled = false },',
      '  -9223372036854775808, 0,',
      ']',
      '[9223372036854775808]',
      '9223372036854775808 = "numeric key"',
    ].join("\r\n");
    const expected = {
      model_context_window: 9223372036854775807n,
      nested: [{ cap: 9223372036854775806n, label: "9223372036854775807", enabled: false }, -9223372036854775808n, 0],
      "9223372036854775808": { "9223372036854775808": "numeric key" },
    };
    expect(parseTomlWithWideIntegers(original)).toEqual(expected);
    writeFileSync(path, original);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true, status: { registrationOwner: "opencodex" } });
    expect(parseTomlWithWideIntegers(readFileSync(path, "utf8"))).toMatchObject(expected);
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(original);
    for (const invalid of ["9223372036854775808", "9223372036854775807 ???"]) {
      const malformed = original + "\nextra = " + invalid;
      writeFileSync(path, malformed);
      expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: false, changed: false });
      expect(readFileSync(path, "utf8")).toBe(malformed);
    }
  });

  test("Codex ignores marker pairs inside multiline values", () => {
    const home = tempHome("ocx-advisor-codex-structural-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const marker = "# ocx-managed:advisor-codex-mcp:v1";
    const original = `note = '''\n${marker} 0 ${"0".repeat(64)}\n[mcp_servers."opencodex-advisor"]\n${marker} end\n'''\n`;
    const options = { homeDir: home };
    writeFileSync(path, original);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true, status: { registrationOwner: "opencodex" } });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  test("Codex can remove its EOF block after routing removed the unterminated prefix", () => {
    const home = tempHome("ocx-advisor-codex-prefix-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home };
    for (const bom of ["", "\ufeff"]) {
      writeFileSync(path, bom + '[profiles.opencodex]\r\nmodel = "fixture"');
      expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
      const routed = removeProfileSection(readFileSync(path, "utf8"));
      expect(routed.startsWith(bom + "# ocx-managed:advisor-codex-mcp:v1 1 ")).toBe(true);
      writeFileSync(path, routed);
      expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
      expect(readFileSync(path, "utf8")).toBe(bom);
    }
  });

  test("Codex registration retains existing uninstall manifest ownership", () => {
    const home = tempHome("ocx-advisor-codex-manifest-");
    const configDir = join(home, ".opencodex");
    mkdirSync(configDir);
    expect(initializeConfigOwnership(configDir)).toBe(true);
    const codexHome = join(configDir, "codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const original = 'model = "operator"\n';
    writeFileSync(path, original);
    const options = { homeDir: home, configDir, env: { CODEX_HOME: codexHome } };
    const resolver = spyOn(configPaths, "getConfigDir").mockReturnValue(configDir);
    try {
      for (const ownership of ["unlisted", "listed"] as const) {
        if (ownership === "listed") expect(recordOwnedConfigPath(configDir, path)).toBe(true);
        expect(configPathOwnership(configDir, path)).toBe(ownership);
        expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
        expect(configPathOwnership(configDir, path)).toBe(ownership);
        expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
        expect(configPathOwnership(configDir, path)).toBe(ownership);
        expect(readFileSync(path, "utf8")).toBe(original);
      }
    } finally {
      resolver.mockRestore();
    }
  });

  test("Codex uses the shared default home only without an explicit home or CODEX_HOME", () => {
    const home = tempHome("ocx-advisor-home-");
    const discovered = join(home, "discovered Codex");
    const resolver = spyOn(codexHomeResolver, "defaultCodexHome").mockReturnValue(discovered);
    try {
      expect(codexAdvisorPaths(home, {}, false).rootDir).toBe(discovered);
      expect(inspectAdvisorMcpClientStatus("codex", {}, { homeDir: home }).configPath).toBe(join(home, ".codex", "config.toml"));
      expect(codexAdvisorPaths(home, { CODEX_HOME: "~" }, false).rootDir).toBe(home);
      expect(codexAdvisorPaths(home, { CODEX_HOME: "~/custom" }, false).rootDir).toBe(join(home, "custom"));
      expect(resolver).toHaveBeenCalledTimes(1);
    } finally {
      resolver.mockRestore();
    }
  });

  test("routing can insert root keys before the first managed Advisor table without taking ownership", () => {
    const home = tempHome("ocx-advisor-codex-routing-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const original = '\ufeff# keep operator comments\r\nmodel = "fixture"\r\n';
    writeFileSync(path, original);
    const options = { homeDir: home, execPath: "fixture", isStandaloneExecutable: true };
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
    const registered = readFileSync(path, "utf8");
    const block = registered.slice(original.length);
    const routed = setRootOpenaiBaseUrl(registered, 10100).content;
    expect(routed.endsWith(block)).toBe(true);
    expect(Bun.TOML.parse(routed.slice(1))).toMatchObject({ model: "fixture", openai_base_url: expect.any(String) });
    writeFileSync(path, routed);
    expect(inspectAdvisorMcpClientStatus("codex", {}, options).registrationOwner).toBe("opencodex");
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(routed.slice(0, -block.length));
  });

  test("routing feature and profile edits retain the following Advisor block", () => {
    const home = tempHome("ocx-advisor-codex-tables-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home, execPath: "fixture", isStandaloneExecutable: true };
    const cases = [
      { table: "[features]\nexample = true\n", edit: (source: string) => ensureFastModeFeature(source, true) },
      { table: '[profiles.opencodex]\nmodel = "fixture"\n', edit: removeProfileSection },
    ];
    for (const fixture of cases) {
      writeFileSync(path, fixture.table);
      expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
      const registered = readFileSync(path, "utf8");
      const edited = fixture.edit(registered);
      expect(edited).not.toBe(registered);
      expect(edited).toContain(registered.slice(fixture.table.length));
      writeFileSync(path, edited);
      expect(inspectAdvisorMcpClientStatus("codex", {}, options).registrationOwner).toBe("opencodex");
      expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    }
  });

  test("Codex leaves inline mcp_servers intact and identifies the unsupported table", () => {
    const home = tempHome("ocx-advisor-codex-inline-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    for (const inline of ['mcp_servers = {}', '"mcp_servers" = { other = { command = "fixture" } } # keep']) {
      const original = `\ufeff# operator fixture\r\n${inline}\r\n[features]\r\nexample = false`;
      writeFileSync(path, original);
      expect(mountAdvisorMcpForClient("codex", { homeDir: home })).toMatchObject({
        ok: false, changed: false, error: expect.stringContaining("inline mcp_servers"),
      });
      expect(readFileSync(path, "utf8")).toBe(original);
    }

    const options = { homeDir: home, execPath: "fixture", isStandaloneExecutable: true };
    const dotted = 'description = """\nmcp_servers = {}\n"""\nmcp_servers.other.command = "fixture-other"\nmcp_servers.other.args = ["one", "two"]\n';
    writeFileSync(path, dotted);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(dotted);

    const owner = JSON.stringify(join(home, ".opencodex"));
    const bypassProxy = '"localhost,127.0.0.1,::1,*.local"';
    const operator = `mcp_servers = { opencodex-advisor = { command = "fixture", args = ["advisor", "mcp"], env = { OPENCODEX_HOME = ${owner}, NO_PROXY = ${bypassProxy}, no_proxy = ${bypassProxy} } } }\n`;
    writeFileSync(path, operator);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({
      ok: true, changed: false, status: { mounted: true, registrationOwner: "operator" },
    });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: false });
    expect(readFileSync(path, "utf8")).toBe(operator);
  });

  test("Codex flags a scalar or array mcp_servers root and preserves the original bytes", () => {
    const home = tempHome("ocx-advisor-codex-invalid-root-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home };
    for (const value of ['"fixture"', "false", "42", '["fixture"]', "2026-01-01T00:00:00Z"]) {
      const original = `\ufeff# operator fixture\r\nmcp_servers = ${value}\r\n`;
      writeFileSync(path, original);
      expect(inspectAdvisorMcpClientStatus("codex", {}, options)).toMatchObject({ mounted: false, trustStatus: "action_required" });
      expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({
        ok: false, changed: false, error: expect.stringContaining("mcp_servers to be a table"),
      });
      expect(readFileSync(path, "utf8")).toBe(original);
    }
  });

  test("Codex reports a completed rename and refreshes status when its verification read fails", () => {
    const home = tempHome("ocx-advisor-codex-readback-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const original = 'model = "fixture"\n';
    writeFileSync(path, original);
    const options = { homeDir: home, execPath: "fixture", isStandaloneExecutable: true };
    const read = codexConfigReader.readBoundedCodexConfig;
    let failOn: "mounted" | "unmounted" | undefined = "mounted";
    const reader = spyOn(codexConfigReader, "readBoundedCodexConfig").mockImplementation((target) => {
      const content = read(target);
      if ((failOn === "mounted" && content?.includes("# ocx-managed:advisor-codex-mcp:v1"))
        || (failOn === "unmounted" && content === original)) {
        failOn = undefined;
        throw new Error("fixture verification read failed");
      }
      return content;
    });
    try {
      expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({
        ok: false, changed: true, error: expect.stringContaining("fixture verification read failed"),
        status: { mounted: true, registrationOwner: "opencodex" },
      });
      expect(Bun.TOML.parse(readFileSync(path, "utf8"))).toMatchObject({
        mcp_servers: { [ADVISOR_MCP_SERVER_NAME]: { command: "fixture" } },
      });
      expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: false });
      failOn = "unmounted";
      expect(unmountAdvisorMcpForClient("codex", options)).toMatchObject({
        ok: false, changed: true, error: expect.stringContaining("fixture verification read failed"),
      });
      expect(readFileSync(path, "utf8")).toBe(original);
    } finally {
      reader.mockRestore();
    }
  });

  test("Codex retains the rename receipt when verification and status reads both fail", () => {
    const homeDir = tempHome("ocx-advisor-codex-receipt-");
    const oldHome = join(homeDir, "old");
    mkdirSync(oldHome);
    const path = join(oldHome, "config.toml");
    const read = codexConfigReader.readBoundedCodexConfig;
    const reader = spyOn(codexConfigReader, "readBoundedCodexConfig").mockImplementation((target, options) => {
      const content = read(target, options);
      if (content?.includes("# ocx-managed:advisor-codex-mcp:v1")) throw new Error("fixture readback unavailable");
      return content;
    });
    try {
      expect(mountAdvisorMcpForClient("codex", { homeDir, env: { CODEX_HOME: oldHome } })).toMatchObject({
        ok: false, changed: true, error: expect.stringContaining("fixture readback unavailable"),
        status: { mounted: false, trustStatus: "action_required" },
      });
    } finally {
      reader.mockRestore();
    }
    expect(syncAdvisorMcpClients({}, { homeDir })).toMatchObject({ errors: [], unmounted: ["codex"] });
    expect(readFileSync(path, "utf8")).toBe("");
  });

  test("Codex registration is explicit, preserves unrelated TOML, and reports action required", () => {
    const home = tempHome("ocx-advisor-codex-");
    const codexHome = join(home, "custom Codex 한글");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const original = '\ufeff# Windows config\r\napproval_policy = "never"\r\n[mcp_servers.user-fixture]\r\ncommand = "user-tool"';
    writeFileSync(path, original);
    const command = join(home, "packaged OpenCodex", "ocx.exe");
    const options = { homeDir: home, env: { CODEX_HOME: "~/custom Codex 한글" }, execPath: command, isStandaloneExecutable: true };
    const advisor = { enabled: true, model: "expert/m", contextSharingConsent: "v1", autoMountMcp: true };
    expect(syncAdvisorMcpClients({ advisor }, options).mounted).not.toContain("codex");
    expect(readFileSync(path, "utf8")).toBe(original);

    expect(syncAdvisorMcpClients({ advisor: { ...advisor, mcpClients: ["codex"] } }, options).mounted).toEqual(["codex"]);
    const registered = readFileSync(path, "utf8");
    expect(registered.startsWith(original + "\r\n")).toBe(true);
    expect(Bun.TOML.parse(registered.slice(1))).toMatchObject({
      approval_policy: "never",
      mcp_servers: {
        "user-fixture": { command: "user-tool" },
        [ADVISOR_MCP_SERVER_NAME]: {
          command,
          args: ["advisor", "mcp"],
          cwd: realpathSync.native(codexHome),
          env: { OPENCODEX_HOME: join(home, ".opencodex") },
        },
      },
    });
    expect(inspectAdvisorMcpClientStatus("codex", { advisor }, options)).toMatchObject({
      configPath: path,
      mounted: true,
      trustStatus: "action_required",
      registrationOwner: "opencodex",
      supportsHooks: false,
      supportsSkills: false,
      defaultAutoMount: false,
    });
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: false });
    expect(syncAdvisorMcpClients({ advisor: { ...advisor, mcpClients: [] } }, options).unmounted).toEqual(["codex"]);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(readdirSync(codexHome)).toEqual(["config.toml"]);
  });

  test("Codex upgrades a verified legacy block in place and can still undo it exactly", () => {
    const home = tempHome("ocx-advisor-codex-legacy-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const original = '\ufeff# Keep this line\r\napproval_policy = "on-request"';
    const owner = join(home, ".opencodex");
    const command = join(home, "bin with spaces", "ocx");
    const legacyBody = [
      '[mcp_servers."opencodex-advisor"]',
      `command = ${JSON.stringify(command)}`,
      'args = ["advisor", "mcp"]',
      `env = { "OPENCODEX_HOME" = ${JSON.stringify(owner)}, "NO_PROXY" = "localhost,127.0.0.1,::1,*.local", "no_proxy" = "localhost,127.0.0.1,::1,*.local" }`,
      "",
    ].join("\r\n");
    writeFileSync(path, original);
    const hash = createHash("sha256").update(JSON.stringify([realpathSync.native(path), owner, "1", legacyBody])).digest("hex");
    writeFileSync(path, `${original}\r\n# ocx-managed:advisor-codex-mcp:v1 1 ${hash}\r\n${legacyBody}# ocx-managed:advisor-codex-mcp:v1 end\r\n`);
    const options = { homeDir: home, execPath: command, isStandaloneExecutable: true };
    expect(inspectAdvisorMcpClientStatus("codex", {}, options).registrationOwner).toBe("opencodex");
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
    const upgraded = readFileSync(path, "utf8");
    expect(upgraded.startsWith(original + "\r\n")).toBe(true);
    expect(Bun.TOML.parse(upgraded.slice(1))).toMatchObject({
      mcp_servers: { [ADVISOR_MCP_SERVER_NAME]: { cwd: realpathSync.native(codexHome), command, args: ["advisor", "mcp"] } },
    });
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: false });
    expect(readFileSync(path, "utf8")).toBe(upgraded);
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  test("Codex preserves both operator-installed and operator-edited Advisor entries", () => {
    const home = tempHome("ocx-advisor-codex-ownership-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home, env: { CODEX_HOME: codexHome }, execPath: "fixture", isStandaloneExecutable: true };
    const operator = '[mcp_servers."opencodex-advisor"]\ncommand = "./operator-launcher"\nargs = ["./entry"]\ncwd = "./operator-workdir"\nenv = { "CUSTOM" = "./relative" }\nenabled = false\n';
    writeFileSync(path, operator);
    expect(inspectAdvisorMcpClientStatus("codex", {}, options)).toMatchObject({
      mounted: true, trustStatus: "action_required", registrationOwner: "operator",
    });
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: false, changed: false, error: expect.stringContaining("operator-owned") });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: false });
    expect(readFileSync(path, "utf8")).toBe(operator);

    writeFileSync(path, "\ufeff");
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: true });
    expect(readFileSync(path, "utf8")).toBe("\ufeff");
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: true });
    const managed = readFileSync(path, "utf8");
    const operatorEquivalent = managed.replace(/^\ufeff?# ocx-managed:advisor-codex-mcp:v1 [^\n]+\n/gm, "");
    writeFileSync(path, operatorEquivalent);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: false });
    expect(inspectAdvisorMcpClientStatus("codex", {}, options).registrationOwner).toBe("operator");
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: false });
    expect(readFileSync(path, "utf8")).toBe(operatorEquivalent);
    const operatorLegacyEquivalent = operatorEquivalent.replace(/^cwd = .*\n/m, "");
    writeFileSync(path, operatorLegacyEquivalent);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: true, changed: false });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: false });
    expect(readFileSync(path, "utf8")).toBe(operatorLegacyEquivalent);

    const edited = managed.replace(/^cwd = .*\n/m, 'cwd = "./operator-workdir"\n');
    writeFileSync(path, edited);
    expect(inspectAdvisorMcpClientStatus("codex", {}, options).registrationOwner).toBe("operator");
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: false, changed: false });
    expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: false });
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  test("Codex deselection after CODEX_HOME moves cleans the recorded file and leaves other clients alone", () => {
    const homeDir = tempHome("ocx-advisor-codex-moved-");
    const configDir = join(homeDir, ".opencodex");
    const oldHome = join(homeDir, "old");
    const newHome = join(homeDir, "new");
    mkdirSync(oldHome);
    mkdirSync(newHome);
    const oldPath = join(oldHome, "config.toml");
    const newPath = join(newHome, "config.toml");
    const original = '# operator config\r\nmodel = "fixture"';
    const foreign = '[mcp_servers."opencodex-advisor"]\ncommand = "operator"\n';
    writeFileSync(oldPath, original);
    writeFileSync(newPath, foreign);
    const at = (CODEX_HOME: string) => ({ homeDir, configDir, env: { CODEX_HOME } });
    const advisor = { enabled: true, model: "expert/m", contextSharingConsent: "v1" };
    const records = () => JSON.parse(readFileSync(join(configDir, "advisor-mcp-entries.json"), "utf8"));
    expect(syncAdvisorMcpClients({ advisor: { ...advisor, mcpClients: ["codex", "commandcode"] } }, at(oldHome)).errors).toEqual([]);
    const before = records();
    expect(before.codex).toEqual({ configPath: realpathSync.native(oldPath), entry: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const other = readFileSync(before.commandcode.configPath, "utf8");
    expect(mountAdvisorMcpForClient("codex", at(newHome)).ok).toBe(false);
    expect(records()).toEqual(before);
    expect(syncAdvisorMcpClients({ advisor: { ...advisor, mcpClients: ["commandcode"] } }, at(newHome)))
      .toMatchObject({ errors: [], unmounted: ["codex"] });
    expect(readFileSync(oldPath, "utf8")).toBe(original);
    expect(readFileSync(newPath, "utf8")).toBe(foreign);
    expect(readFileSync(before.commandcode.configPath, "utf8")).toBe(other);
    expect(records()).toEqual({ commandcode: before.commandcode });
  });

  test("Codex remount moves ownership but preserves an operator edit in the previous home", () => {
    const homeDir = tempHome("ocx-advisor-codex-remount-");
    const oldHome = join(homeDir, "old");
    const newHome = join(homeDir, "new");
    mkdirSync(oldHome);
    mkdirSync(newHome);
    const oldPath = join(oldHome, "config.toml");
    const at = (CODEX_HOME: string) => ({ homeDir, env: { CODEX_HOME } });
    expect(mountAdvisorMcpForClient("codex", at(oldHome)).ok).toBe(true);
    const edited = readFileSync(oldPath, "utf8").replace(/^command = .*$/m, 'command = "operator"');
    writeFileSync(oldPath, edited);
    expect(mountAdvisorMcpForClient("codex", at(newHome)).ok).toBe(true);
    expect(unmountAdvisorMcpForClient("codex", at(oldHome))).toEqual({ ok: true, changed: true });
    expect(readFileSync(oldPath, "utf8")).toBe(edited);
    expect(readFileSync(join(newHome, "config.toml"), "utf8")).toBe("");
  });

  test("Codex retries failed cleanup of a previous home without a mount in the current home", () => {
    const homeDir = tempHome("ocx-advisor-codex-retry-");
    const oldHome = join(homeDir, "old");
    mkdirSync(oldHome);
    const path = join(oldHome, "config.toml");
    const queue = () => JSON.parse(readFileSync(join(homeDir, ".opencodex", "advisor-pending-cleanup.json"), "utf8"));
    expect(mountAdvisorMcpForClient("codex", { homeDir, env: { CODEX_HOME: oldHome } }).ok).toBe(true);
    const managed = readFileSync(path, "utf8");
    writeFileSync(path, managed + "invalid = [");
    expect(syncAdvisorMcpClients({}, { homeDir })).toMatchObject({
      errors: [{ clientId: "codex", message: expect.stringContaining("verify Advisor cleanup") }], unmounted: [],
    });
    expect(queue()).toMatchObject([{ kind: "mcp", clientId: "codex", configPath: realpathSync.native(path) }]);
    expect(readFileSync(path, "utf8")).toBe(managed + "invalid = [");
    writeFileSync(path, managed);
    expect(syncAdvisorMcpClients({}, { homeDir })).toMatchObject({ errors: [], unmounted: ["codex"] });
    expect(readFileSync(path, "utf8")).toBe("");
    expect(queue()).toEqual([]);
  });

  test("Codex deselection recovers the current home alongside recorded and pending homes in one sync", () => {
    const homeDir = tempHome("ocx-advisor-codex-interrupted-");
    const configDir = join(homeDir, ".opencodex");
    const setup = (name: string) => {
      const CODEX_HOME = join(homeDir, name);
      mkdirSync(CODEX_HOME);
      return { path: join(CODEX_HOME, "config.toml"), options: { homeDir, configDir, env: { CODEX_HOME } } };
    };
    const pending = setup("pending"), recorded = setup("recorded"), current = setup(".codex");
    expect(mountAdvisorMcpForClient("codex", pending.options).ok).toBe(true);
    const managed = readFileSync(pending.path, "utf8");
    writeFileSync(pending.path, managed + "invalid = [");
    expect(unmountAdvisorMcpForClient("codex", pending.options).ok).toBe(false);
    expect(mountAdvisorMcpForClient("codex", recorded.options)).toMatchObject({ ok: false, changed: true });
    writeFileSync(pending.path, managed);
    // Publish directly to simulate a stop before the new receipt could replace the old one.
    expect(syncCodexAdvisorRegistration(current.path, ADVISOR_MCP_SERVER_NAME, configDir, {
      command: "fixture", args: ["advisor", "mcp"], env: { OPENCODEX_HOME: configDir },
    })).toEqual({ ok: true, changed: true });
    expect(syncAdvisorMcpClients({}, { homeDir, configDir })).toMatchObject({ errors: [], unmounted: ["codex"] });
    for (const { path } of [pending, recorded, current]) expect(readFileSync(path, "utf8")).toBe("");
    expect(JSON.parse(readFileSync(join(configDir, "advisor-pending-cleanup.json"), "utf8"))).toEqual([]);
  });

  test("Codex cleanup never substitutes a newer same-path digest for a recorded or queued digest", () => {
    const homeDir = tempHome("ocx-advisor-codex-replaced-");
    const configDir = join(homeDir, ".opencodex");
    const dir = join(homeDir, ".codex");
    mkdirSync(dir);
    const path = join(dir, "config.toml");
    const options = { homeDir, configDir };
    for (const queued of [false, true]) {
      expect(mountAdvisorMcpForClient("codex", options).ok).toBe(true);
      if (queued) {
        const managed = readFileSync(path, "utf8");
        writeFileSync(path, managed + "invalid = [");
        expect(unmountAdvisorMcpForClient("codex", options).ok).toBe(false);
        writeFileSync(path, managed);
      }
      expect(syncCodexAdvisorRegistration(path, ADVISOR_MCP_SERVER_NAME, configDir, {
        command: "newer", args: ["advisor", "mcp"], env: { OPENCODEX_HOME: configDir },
      })).toEqual({ ok: true, changed: true });
      const newer = readFileSync(path, "utf8");
      expect(unmountAdvisorMcpForClient("codex", options)).toEqual({ ok: true, changed: false });
      expect(readFileSync(path, "utf8")).toBe(newer);
    }
  });

  test("Codex refuses invalid TOML and respects the shared config writer lock", () => {
    const home = tempHome("ocx-advisor-codex-lock-");
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome);
    const path = join(codexHome, "config.toml");
    const options = { homeDir: home, env: { CODEX_HOME: codexHome } };
    const malformed = "[mcp_servers.\n";
    writeFileSync(path, malformed);
    expect(mountAdvisorMcpForClient("codex", options)).toMatchObject({ ok: false, changed: false });
    expect(readFileSync(path, "utf8")).toBe(malformed);
    const original = 'model = "fixture"\n';
    writeFileSync(path, original);
    const locked = withConfigWriteLock(path, () => mountAdvisorMcpForClient("codex", options));
    expect(locked).toMatchObject({ ok: true, value: { ok: false, changed: false } });
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  test("transcript reading remains bounded when a file grows after discovery", async () => {
    const { readBoundedTranscriptFile } = await import("../../src/advisor/transcript-read");
    const home = tempHome("ocx-advisor-transcript-bound-");
    const path = join(home, "session.jsonl");
    writeFileSync(path, "small");
    expect(statSync(path).size).toBeLessThan(4 * 1024 * 1024);
    expect(readBoundedTranscriptFile(path)).toBe("small");
    appendFileSync(path, Buffer.alloc(4 * 1024 * 1024));
    expect(readBoundedTranscriptFile(path)).toBeUndefined();
  });
  test("MCP call bounds a stalled local HTTP response body", async () => {
    const bodyStarted = Promise.withResolvers<void>();
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
          bodyStarted.resolve();
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const result = await Promise.race([
      callAdvisorConsultApi({ consultationId: "existing" }, { baseUrl: "http://proxy.test", fetchImpl, waitMs: 0 }),
      bodyStarted.promise.then(() => Bun.sleep(1500)).then(() => null),
    ]);
    expect(result?.isError).toBe(true);
    expect(result?.content[0]?.text).toContain("Poll the same consultationId again.");
  });
  test("MCP call bounds a stalled fetch and preserves caller cancellation", async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(new Error("cancelled"));
        else init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      })) as typeof fetch;
    const result = await callAdvisorConsultApi({ question: "test" }, { baseUrl: "http://proxy.test", fetchImpl, waitMs: 0 });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("the consultation may still be running");
    const caller = new AbortController();
    caller.abort();
    const cancelled = await callAdvisorConsultApi({ question: "test" }, { baseUrl: "http://proxy.test", fetchImpl, waitMs: 0 }, caller.signal);
    expect(cancelled.isError).toBe(true);
    expect(cancelled.content[0]?.text).not.toContain("timed out");
  });
  test("a valid MCP request completes preflight before sending and respects cancellation during setup", async () => {
    const events: string[] = [];
    const caller = new AbortController();
    const options = {
      baseUrl: "http://proxy.test",
      prepareRuntime: async () => { events.push("prepare"); },
      fetchImpl: (async () => {
        events.push("send");
        return Response.json({ status: "completed", content: "done" });
      }) as typeof fetch,
    };
    expect((await callAdvisorConsultApi({}, options)).isError).toBe(true);
    expect(events).toEqual([]);
    await callAdvisorConsultApi({ consultationId: "existing" }, options);
    expect(events).toEqual(["prepare", "send"]);
    const preparing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = callAdvisorConsultApi({ question: "review" }, {
      ...options,
      prepareRuntime: () => { events.push("prepare"); preparing.resolve(); return release.promise; },
    }, caller.signal);
    await preparing.promise;
    caller.abort();
    try {
      expect((await pending).isError).toBe(true);
      expect(events).toEqual(["prepare", "send", "prepare"]);
    } finally {
      release.resolve();
    }
  });
  test("a setup deadline reports that the question was never sent and allows a fresh call", async () => {
    const ready = Promise.withResolvers<void>();
    let sends = 0;
    const fetchImpl = (async () => {
      sends++;
      return Response.json({ status: "completed", content: "done" });
    }) as typeof fetch;
    const options = { baseUrl: "http://proxy.test", fetchImpl, waitMs: 0, prepareRuntime: () => ready.promise };
    const result = await callAdvisorConsultApi({ question: "review" }, options);
    ready.resolve();
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("setup timed out");
    expect(result.content[0]?.text).toContain("no consultation request was sent");
    expect(result.content[0]?.text).not.toContain("may still be running");
    expect(sends).toBe(0);
    expect((await callAdvisorConsultApi({ question: "review" }, options)).content[0]?.text).toBe("done");
    expect(sends).toBe(1);
  });
  test("MCP subtracts setup time from both start and poll waits without losing the polling ID", async () => {
    const waits: number[] = [];
    const options = {
      baseUrl: "http://proxy.test",
      prepareRuntime: () => Bun.sleep(30),
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        waits.push(JSON.parse(String(init?.body)).waitMs);
        return Response.json({ status: "in_progress", consultationId: "same", elapsedMs: 50 }, { status: 202 });
      }) as typeof fetch,
    };
    const start = await callAdvisorConsultApi({ question: "review" }, { ...options, waitMs: 45_000 });
    const next = JSON.parse(start.content[0]!.text).nextCallArguments;
    expect(next).toEqual({ consultationId: "same", afterElapsedMs: 50 });
    const poll = await callAdvisorConsultApi(next, { ...options, waitMs: 1 });
    expect(JSON.parse(poll.content[0]!.text).consultationId).toBe("same");
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThan(45_000);
    expect(waits[1]).toBe(0);
  });
  test.each(["abort", "deadline"] as const)("MCP stops waiting for stalled discovery on %s and never sends late", async mode => {
    const caller = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let sends = 0;
    let discoverySignal: AbortSignal | undefined;
    const pending = callAdvisorConsultApi({ question: "review" }, {
      waitMs: 0,
      findLiveProxy: async io => {
        discoverySignal = io?.signal;
        started.resolve();
        await release.promise;
        return { pid: null, port: 10100, source: "config" };
      },
      fetchImpl: (async () => { sends++; return Response.json({ content: "late" }); }) as typeof fetch,
    }, caller.signal);
    await started.promise;
    if (mode === "abort") caller.abort();
    try {
      const result = await Promise.race([pending, Bun.sleep(mode === "abort" ? 250 : 1600).then(() => null)]);
      expect(result?.isError).toBe(true);
      expect(result?.content[0]?.text).toContain("no consultation request was sent");
      expect(discoverySignal?.aborted).toBe(true);
    } finally {
      release.resolve();
      await pending;
      await Bun.sleep(0);
    }
    expect(sends).toBe(0);
  });
  test("MCP budgets proxy discovery and uses the verified endpoint once", async () => {
    let probes = 0;
    let deadlineAt: number | undefined;
    const started = Date.now();
    let postedWait = -1;
    const result = await callAdvisorConsultApi({ consultationId: "existing" }, {
      waitMs: 5000,
      prepareRuntime: () => Bun.sleep(30),
      findLiveProxy: async io => {
        probes++;
        deadlineAt = io?.deadlineAt;
        await Bun.sleep(50);
        return { pid: null, port: 12345, hostname: "127.0.0.1", source: "runtime" };
      },
      fetchImpl: (async (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:12345/api/advisor/consult");
        postedWait = JSON.parse(String(init?.body)).waitMs;
        return Response.json({ content: "done" });
      }) as typeof fetch,
    });
    expect(result.content[0]?.text).toBe("done");
    expect(probes).toBe(1);
    expect(deadlineAt).toBeGreaterThan(started);
    expect(deadlineAt).toBeLessThan(Date.now() + 6000);
    expect(postedWait).toBeGreaterThan(0);
    expect(postedWait).toBeLessThan(4950);
  });
  test("MCP identifiers scope budgets without selecting local transcripts", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ status: "completed", content: "done" });
    }) as typeof fetch;
    await callAdvisorConsultApi(
      { question: "review", context: "caller context", taskId: "task-file", sessionId: "session-file" },
      { baseUrl: "http://proxy.test", fetchImpl, waitMs: 1000 },
    );
    await callAdvisorConsultApi(
      { question: "review session", sessionId: "session-file" },
      { baseUrl: "http://proxy.test", fetchImpl, waitMs: 0 },
    );
    expect(bodies).toEqual([
      { question: "review", context: "caller context", budgetId: "task-file", waitMs: 1000 },
      { question: "review session", budgetId: "session-file", waitMs: 0 },
    ]);

    const root = tempHome("ocx-advisor-mcp-transcript-boundary-");
    writeFileSync(join(root, "task-file.jsonl"), JSON.stringify({ type: "message", message: { role: "user", content: "fixture transcript" } }));
    const budget = createAdvisorTaskBudget(join(root, "budget.sqlite"));
    let sentMessages = "";
    const config = { port: 10100, providers: {}, advisor: {
      enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1",
      contextMode: "full", policy: "adaptive", maxConsultationsPerTask: 1,
    } } as unknown as OcxConfig;
    const response = await runExternalAdvisorConsult(
      config,
      bodies[0],
      {
        budget,
        workbuddyProjectsDir: root,
        consultFn: async input => {
          sentMessages = JSON.stringify(input.parsed.context.messages);
          return { ok: true, advice: "done", advisorModel: "expert/gpt-6-astra", durationMs: 1 };
        },
      },
    );
    expect(response.status).toBe(200);
    expect(sentMessages).toContain("caller context");
    expect(sentMessages).toContain("review");
    expect(sentMessages).not.toContain("fixture transcript");
    const next = await runExternalAdvisorConsult(config, { ...bodies[0], question: "follow-up" }, {
      budget,
      consultFn: async () => { throw new Error("Budget exhausted before dispatch"); },
    });
    expect(next.status).toBe(429);
    expect(next.body.error).toMatchObject({ code: "advisor_budget_exhausted" });
  });
  test("transcript selection prefers the session over a newer task fallback and filters direct advisor calls", () => {
    const root = tempHome("ocx-advisor-transcript-priority-");
    writeFileSync(join(root, "session.jsonl"), [
      JSON.stringify({ type: "message", message: { role: "user", content: "session content" } }),
      JSON.stringify({ type: "function_call", name: "consult_advisor", callId: "old", arguments: '{"question":"ordinary question"}' }),
      JSON.stringify({ type: "function_call_result", callId: "old", output: "old advice" }),
    ].join("\n"));
    writeFileSync(join(root, "task.jsonl"), JSON.stringify({ type: "message", message: { role: "user", content: "wrong task content" } }));
    utimesSync(join(root, "session.jsonl"), new Date(1_000), new Date(1_000));
    const result = loadWorkBuddySessionMessages({ sessionId: "session", taskId: "task", workbuddyProjectsDir: root, nowMs: Date.now() });
    const content = JSON.stringify(result.messages);
    expect(content).toContain("session content");
    expect(content).not.toContain("wrong task content");
    expect(content).not.toContain("ordinary question");
    expect(content).not.toContain("old advice");
  });
  test("an explicit homeDir never follows the host's client config-directory override", () => {
    const home = tempHome("ocx-advisor-env-");
    const outside = tempHome("ocx-advisor-outside-");
    const saved = process.env.QODER_CONFIG_DIR;
    process.env.QODER_CONFIG_DIR = outside;
    try {
      expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir: join(home, ".opencodex") }).ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.QODER_CONFIG_DIR; else process.env.QODER_CONFIG_DIR = saved;
    }
    expect(existsSync(join(outside, "settings.json"))).toBe(false);
    expect(existsSync(join(home, ".qoder", "settings.json"))).toBe(true);
  });

  // These run generated POSIX shell and a POSIX PATH; native Windows has neither.
  test.skipIf(process.platform === "win32")("hook paths stay literal in the script and in the registered command", () => {
    const root = tempHome("ocx-advisor-quote-");
    const marker = join(root, "substituted");
    const backtick = String.fromCharCode(96);
    const hostile = join(root, "a b $(touch " + marker + ") " + backtick + "touch " + marker + backtick + " it's");
    const script = buildNoticeHookScript(hostile, join(hostile, "bun"));
    const assignments = script.split("\n").filter(line => line.startsWith("BUN_BIN=") || line.startsWith("CFG_PATH="));
    expect(assignments).toHaveLength(2);
    const run = spawnSync("sh", ["-c", assignments.join("\n") + "\nprintf '%s\\n%s' \"$BUN_BIN\" \"$CFG_PATH\""], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(join(hostile, "bun") + "\n" + join(hostile, "config.json"));
    expect(existsSync(marker)).toBe(false);

    const home = tempHome("ocx advisor home ");
    expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir: join(home, ".opencodex"), env: {} }).ok).toBe(true);
    const settings = JSON.parse(readFileSync(join(home, ".qoder", "settings.json"), "utf8")) as { hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }> } };
    const scriptPath = join(home, ".qoder", "hooks", "opencodex-advisor-notice.sh");
    expect(settings.hooks.UserPromptSubmit.at(-1)!.hooks[0]!.command).toBe(advisorHookCommand(scriptPath));
    expect(advisorHookCommand(scriptPath)).toBe(shellQuote(scriptPath));
  });

  test.skipIf(process.platform === "win32")("hook stays quiet when its settings or runtime are unavailable, or the proxy answers with an error", () => {
    const home = tempHome("ocx-advisor-hook-ready-");
    const bin = join(home, "bin");
    mkdirSync(bin);
    // A curl stand-in that reports the HTTP status the hook asks for with -w.
    writeFileSync(join(bin, "curl"), "#!/bin/sh\nprintf '%s' \"${HEALTH_STATUS:-200}\"\nexit 0\n", { mode: 0o755 });
    const run = (execPath: string, status = "200") => spawnSync("sh", ["-c", buildNoticeHookScript(home, execPath)],
      { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, USERPROFILE: home, HEALTH_STATUS: status }, input: "{}" });
    expect(run(process.execPath).stdout).toBe("");
    writeFileSync(join(home, "config.json"), JSON.stringify({ advisor: { enabled: true, model: "expert", contextSharingConsent: "v1" } }));
    expect(run(join(home, "missing-bun")).stdout).toBe("");
    expect(run(process.execPath, "404").stdout).toBe("");
    expect(run(process.execPath, "302").stdout).toBe("");
    expect(run(process.execPath).stdout).toContain("active and ready");
  });

  test("automatic MCP mounting is off unless the operator turns it on", () => {
    const config = { advisor: { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1" } } as Pick<OcxConfig, "advisor">;
    expect(resolveAdvisorSettings(config).autoMountMcp).toBe(false);
  });

  test("a user-created opencodex-advisor MCP entry is neither replaced nor removed", () => {
    const home = tempHome("ocx-advisor-owner-");
    const configDir = join(home, ".opencodex");
    const settingsPath = join(home, ".qoder", "settings.json");
    mkdirSync(join(home, ".qoder"), { recursive: true });
    const userText = JSON.stringify({ mcpServers: { [ADVISOR_MCP_SERVER_NAME]: { command: "/opt/my-own-advisor" } } }, null, 2) + "\n";
    writeFileSync(settingsPath, userText);
    const refused = mountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {} });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("OpenCodex did not write it");
    expect(readFileSync(settingsPath, "utf8")).toBe(userText);
    unmountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {} });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toEqual({ command: "/opt/my-own-advisor" });

    // An entry OpenCodex wrote is replaced and removed as before, including after its launch command changes.
    writeFileSync(settingsPath, "{}\n");
    expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {}, execPath: "/old/bun" }).ok).toBe(true);
    expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {}, execPath: "/new/bun" }).ok).toBe(true);
    expect(unmountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {}, execPath: "/new/bun" }).changed).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).mcpServers?.[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
  });
  test("clients sharing one config entry retain ownership when selection changes", () => {
    const home = tempHome("ocx-advisor-shared-slot-");
    const configDir = join(home, ".opencodex");
    const shared = join(home, "shared");
    const opts = { homeDir: home, configDir, env: { WORKBUDDY_CONFIG_DIR: shared }, execPath: "/old/bun" };
    expect(mountAdvisorMcpForClient("workbuddy", opts).ok).toBe(true);
    expect(mountAdvisorMcpForClient("workbuddy-ai", opts).ok).toBe(true);
    expect(mountAdvisorMcpForClient("workbuddy-ai", { ...opts, execPath: "/new/bun" }).ok).toBe(true);
    expect(readFileSync(join(shared, "mcp.json"), "utf8")).toContain("/new/bun");
    expect(unmountAdvisorMcpForClient("workbuddy-ai", { ...opts, execPath: "/new/bun" }).ok).toBe(true);
    // WorkBuddy still records the shared entry, updated along with the rewrite, so it stays until WorkBuddy unmounts too.
    expect(readFileSync(join(shared, "mcp.json"), "utf8")).toContain("/new/bun");
    expect(unmountAdvisorMcpForClient("workbuddy", { ...opts, execPath: "/new/bun" }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(shared, "mcp.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
  });
  test("switching clients preserves a shared config reached through a directory alias", () => {
    const home = tempHome("ocx-advisor-path-alias-");
    const configDir = join(home, ".opencodex");
    const realDir = join(home, "qoder-real");
    const alias = join(home, "qoder-alias");
    mkdirSync(realDir);
    symlinkSync(realDir, alias, process.platform === "win32" ? "junction" : "dir");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: realDir, QODERCN_CONFIG_DIR: alias }, execPath: "/same/bun" };
    expect(mountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    const config = { advisor: { enabled: true, model: "expert/m", contextSharingConsent: "v1", mcpClients: ["qoder-cn"] } } as Pick<OcxConfig, "advisor">;
    expect(syncAdvisorMcpClients(config, opts).errors).toEqual([]);
    expect(JSON.parse(readFileSync(join(realDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
  });
  test("deselecting after a config-path change cleans only the recorded entry at the old path", () => {
    const home = tempHome("ocx-advisor-stale-path-");
    const configDir = join(home, ".opencodex");
    const oldDir = join(home, "old-qoder");
    const newDir = join(home, "new-qoder");
    const oldOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: oldDir } };
    const newOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: newDir } };
    expect(mountAdvisorMcpForClient("qoder", oldOpts).ok).toBe(true);
    mkdirSync(newDir, { recursive: true });
    // The new directory holds the user's own same-named entry, which OpenCodex never recorded.
    const userEntry = '{"mcpServers":{"opencodex-advisor":{"command":"user-owned"}}}';
    writeFileSync(join(newDir, "settings.json"), userEntry);
    const record = join(configDir, "advisor-mcp-entries.json");
    expect(readFileSync(record, "utf8")).toContain("qoder");
    const sync = syncAdvisorMcpClients({ advisor: { enabled: false } }, newOpts);
    expect(sync.errors).toEqual([]);
    expect(JSON.parse(readFileSync(join(oldDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    expect(readFileSync(join(newDir, "settings.json"), "utf8")).toBe(userEntry);
    expect(JSON.parse(readFileSync(record, "utf8")).qoder).toBeUndefined();
  });
  test("a hook registration OpenCodex did not record is never rewritten or removed", () => {
    const home = tempHome("ocx-advisor-user-hook-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "qoder");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: dir } };
    mkdirSync(dir, { recursive: true });
    const command = advisorHookCommand(join(dir, "hooks", "opencodex-advisor-notice.sh"));
    const userDoc = { hooks: { UserPromptSubmit: [{ matcher: "mine", hooks: [{ type: "command", command }, { type: "command", command: "/usr/local/bin/other.sh" }] }] }, mcpServers: {} };
    writeFileSync(join(dir, "settings.json"), JSON.stringify(userDoc));
    expect(mountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    const mounted = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(mounted.hooks).toEqual(userDoc.hooks);
    expect(mounted.mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    expect(unmountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    const unmounted = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(unmounted.hooks).toEqual(userDoc.hooks);
    expect(unmounted.mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    // The user's registration still runs the hook script, so it is kept.
    expect(existsSync(join(dir, "hooks", "opencodex-advisor-notice.sh"))).toBe(true);
  });
  test("remounting a selected client after its config directory moved cleans the old location first", () => {
    const home = tempHome("ocx-advisor-moved-selected-");
    const configDir = join(home, ".opencodex");
    const oldDir = join(home, "old-qoder");
    const newDir = join(home, "new-qoder");
    const oldOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: oldDir } };
    const newOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: newDir } };
    const selected = { advisor: { enabled: true, model: "fixture/m", contextSharingConsent: "v1", mcpClients: ["qoder"] } } as unknown as OcxConfig;
    expect(syncAdvisorMcpClients(selected, oldOpts).errors).toEqual([]);
    const oldDoc = () => JSON.parse(readFileSync(join(oldDir, "settings.json"), "utf8"));
    expect(oldDoc().mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    expect(oldDoc().hooks.UserPromptSubmit).toHaveLength(1);
    expect(syncAdvisorMcpClients(selected, newOpts).errors).toEqual([]);
    expect(oldDoc().mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    expect(oldDoc().hooks).toBeUndefined();
    expect(existsSync(join(oldDir, "hooks", "opencodex-advisor-notice.sh"))).toBe(false);
    expect(existsSync(join(oldDir, "skills", "opencodex-advisor", "SKILL.md"))).toBe(false);
    expect(existsSync(join(newDir, "hooks", "opencodex-advisor-notice.sh"))).toBe(true);
    expect(existsSync(join(newDir, "skills", "opencodex-advisor", "SKILL.md"))).toBe(true);
    const newDoc = () => JSON.parse(readFileSync(join(newDir, "settings.json"), "utf8"));
    expect(newDoc().mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    expect(syncAdvisorMcpClients({ advisor: { enabled: false } }, newOpts).errors).toEqual([]);
    expect(newDoc().mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    expect(newDoc().hooks).toBeUndefined();
  });
  test("a separate user registration of the recorded command makes hook removal ambiguous, so nothing is removed", () => {
    const home = tempHome("ocx-advisor-ambiguous-hook-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "qoder");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: dir } };
    expect(mountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    const settingsPath = join(dir, "settings.json");
    const script = join(dir, "hooks", "opencodex-advisor-notice.sh");
    const doc = JSON.parse(readFileSync(settingsPath, "utf8"));
    const userGroup = { matcher: "mine", hooks: [{ type: "command", command: advisorHookCommand(script) }] };
    doc.hooks.UserPromptSubmit.push(userGroup);
    writeFileSync(settingsPath, JSON.stringify(doc));
    expect(unmountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    const after = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(after.hooks.UserPromptSubmit).toEqual(doc.hooks.UserPromptSubmit);
    expect(existsSync(script)).toBe(true);
    // Once the user removes their own registration, the queued cleanup completes on the next unmount.
    after.hooks.UserPromptSubmit = after.hooks.UserPromptSubmit.filter((group: { matcher?: string }) => group.matcher !== "mine");
    writeFileSync(settingsPath, JSON.stringify(after));
    expect(unmountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).hooks).toBeUndefined();
    expect(existsSync(script)).toBe(false);
  });
  test("moving a selected client keeps the old location when the destination refuses, and retries an unreadable old file", () => {
    const home = tempHome("ocx-advisor-moved-refused-");
    const configDir = join(home, ".opencodex");
    const oldDir = join(home, "old-qoder");
    const newDir = join(home, "new-qoder");
    const oldOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: oldDir } };
    const newOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: newDir } };
    expect(mountAdvisorMcpForClient("qoder", oldOpts).ok).toBe(true);
    const oldSettings = join(oldDir, "settings.json");
    const oldBefore = readFileSync(oldSettings, "utf8");
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(newDir, "settings.json"), JSON.stringify({ mcpServers: { [ADVISOR_MCP_SERVER_NAME]: { command: "user-owned" } } }));
    expect(mountAdvisorMcpForClient("qoder", newOpts).ok).toBe(false);
    expect(readFileSync(oldSettings, "utf8")).toBe(oldBefore);
    // The user clears the destination; the old file is unreadable at the time of the move.
    writeFileSync(join(newDir, "settings.json"), "{}");
    writeFileSync(oldSettings, "{ not json");
    expect(mountAdvisorMcpForClient("qoder", newOpts).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(newDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    expect(readFileSync(oldSettings, "utf8")).toBe("{ not json");
    // Repaired later, the old file is cleaned by the next mount of that client.
    writeFileSync(oldSettings, oldBefore);
    expect(mountAdvisorMcpForClient("qoder", newOpts).ok).toBe(true);
    const repaired = JSON.parse(readFileSync(oldSettings, "utf8"));
    expect(repaired.mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    expect(repaired.hooks).toBeUndefined();
  });
  test("moving a client keeps the old hook script while an unrecorded user hook still runs it", () => {
    const home = tempHome("ocx-advisor-moved-user-hook-");
    const configDir = join(home, ".opencodex");
    const oldDir = join(home, "old-qoder");
    const newDir = join(home, "new-qoder");
    const oldOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: oldDir } };
    const newOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: newDir } };
    mkdirSync(oldDir, { recursive: true });
    const oldScript = join(oldDir, "hooks", "opencodex-advisor-notice.sh");
    const userHooks = { UserPromptSubmit: [{ hooks: [{ type: "command", command: advisorHookCommand(oldScript) }] }] };
    writeFileSync(join(oldDir, "settings.json"), JSON.stringify({ hooks: userHooks, mcpServers: {} }));
    expect(mountAdvisorMcpForClient("qoder", oldOpts).ok).toBe(true);
    expect(mountAdvisorMcpForClient("qoder", newOpts).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(oldDir, "settings.json"), "utf8")).hooks).toEqual(userHooks);
    expect(existsSync(oldScript)).toBe(true);
  });
  // A read-only directory blocks writes only for a non-root POSIX user.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a cleanup item that fails is reported and kept while the other clients' cleanup still runs", () => {
    const home = tempHome("ocx-advisor-cleanup-failure-");
    const configDir = join(home, ".opencodex");
    const qoderDir = join(home, "qoder");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: qoderDir } };
    expect(mountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    expect(mountAdvisorMcpForClient("commandcode", opts).ok).toBe(true);
    const commandCodeConfig = join(home, ".commandcode", "mcp.json");
    expect(JSON.parse(readFileSync(commandCodeConfig, "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    chmodSync(qoderDir, 0o500);
    try {
      const sync = syncAdvisorMcpClients({ advisor: { enabled: false } }, opts);
      expect(sync.errors.some(error => error.message.includes(qoderDir))).toBe(true);
      expect(JSON.parse(readFileSync(commandCodeConfig, "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
    } finally {
      chmodSync(qoderDir, 0o700);
    }
    expect(syncAdvisorMcpClients({ advisor: { enabled: false } }, opts).errors).toEqual([]);
    expect(JSON.parse(readFileSync(join(qoderDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
  });
  test("a user hook that runs the script by its unquoted path keeps the script and stops a second registration", () => {
    const home = tempHome("ocx-advisor-unquoted-hook-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "qoder");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: dir } };
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "hooks", "opencodex-advisor-notice.sh");
    const userHooks = { UserPromptSubmit: [{ hooks: [{ type: "command", command: script }] }] };
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: userHooks, mcpServers: {} }));
    expect(mountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).hooks).toEqual(userHooks);
    expect(existsSync(script)).toBe(true);
    expect(unmountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).hooks).toEqual(userHooks);
    expect(existsSync(script)).toBe(true);
  });
  test("a user file carrying the OpenCodex marker is neither overwritten nor deleted without a record", () => {
    const home = tempHome("ocx-advisor-marked-user-file-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "qoder");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: dir } };
    const skill = join(dir, "skills", "opencodex-advisor", "SKILL.md");
    mkdirSync(join(dir, "skills", "opencodex-advisor"), { recursive: true });
    const userText = "<!-- ocx-managed:opencodex-advisor-skill:v1 -->\nMy own notes I wrote by hand.\n";
    writeFileSync(skill, userText);
    const mount = mountAdvisorMcpForClient("qoder", opts);
    expect(mount.ok).toBe(false);
    expect(mount.error).toContain("did not record writing");
    expect(readFileSync(skill, "utf8")).toBe(userText);
    expect(unmountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    expect(readFileSync(skill, "utf8")).toBe(userText);
    // A file OpenCodex wrote and the user then edited is the user's too: unmount leaves it.
    const other = join(home, "qoder-two");
    const otherOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: other } };
    expect(mountAdvisorMcpForClient("qoder", otherOpts).ok).toBe(true);
    const otherSkill = join(other, "skills", "opencodex-advisor", "SKILL.md");
    appendFileSync(otherSkill, "\nMy addition.\n");
    const edited = readFileSync(otherSkill, "utf8");
    expect(unmountAdvisorMcpForClient("qoder", otherOpts).ok).toBe(true);
    expect(readFileSync(otherSkill, "utf8")).toBe(edited);
  });
  test("upgrading one of two clients that share a config directory keeps the other client's ownership current", () => {
    const home = tempHome("ocx-advisor-shared-upgrade-");
    const configDir = join(home, ".opencodex");
    const shared = join(home, "workbuddy-shared");
    const env = { WORKBUDDY_CONFIG_DIR: shared };
    const at = (execPath: string) => ({ homeDir: home, configDir, env, execPath });
    expect(mountAdvisorMcpForClient("workbuddy", at("/old/bun")).ok).toBe(true);
    expect(mountAdvisorMcpForClient("workbuddy-ai", at("/old/bun")).ok).toBe(true);
    expect(mountAdvisorMcpForClient("workbuddy", at("/new/bun")).ok).toBe(true);
    const mcpPath = join(shared, "mcp.json");
    const entry = () => JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers?.[ADVISOR_MCP_SERVER_NAME];
    const upgraded = entry();
    expect(JSON.stringify(upgraded)).toContain("/new/bun");
    expect(unmountAdvisorMcpForClient("workbuddy", at("/new/bun")).ok).toBe(true);
    // WorkBuddy AI still owns the shared, upgraded entry.
    expect(entry()).toEqual(upgraded);
    expect(unmountAdvisorMcpForClient("workbuddy-ai", at("/new/bun")).ok).toBe(true);
    expect(entry()).toBeUndefined();
    const leftovers = readdirSync(shared, { recursive: true }).map(String).filter(name => name.includes("opencodex-advisor"));
    expect(leftovers).toEqual([]);
    const queue = join(configDir, "advisor-pending-cleanup.json");
    expect(existsSync(queue) ? JSON.parse(readFileSync(queue, "utf8")) : []).toEqual([]);
  });
  test("a client with a different entry format never replaces another client's entry in a shared file", () => {
    const home = tempHome("ocx-advisor-shared-format-");
    const configDir = join(home, ".opencodex");
    const shared = join(home, "shared");
    const opts = { homeDir: home, configDir, env: { WORKBUDDY_CONFIG_DIR: shared, COMMANDCODE_CONFIG_DIR: shared } };
    expect(mountAdvisorMcpForClient("workbuddy", opts).ok).toBe(true);
    const before = readFileSync(join(shared, "mcp.json"), "utf8");
    const second = mountAdvisorMcpForClient("commandcode", opts);
    expect(second.ok).toBe(false);
    expect(second.error).toContain("OpenCodex wrote it for workbuddy");
    expect(readFileSync(join(shared, "mcp.json"), "utf8")).toBe(before);
  });
  test("a hook already registered through another spelling of the same script is not registered twice", () => {
    const home = tempHome("ocx-advisor-hook-alias-");
    const configDir = join(home, ".opencodex");
    const real = join(home, "qoder-real");
    const alias = join(home, "qoder-alias");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
    expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: { QODER_CONFIG_DIR: real } }).ok).toBe(true);
    expect(mountAdvisorMcpForClient("qoder-cn", { homeDir: home, configDir, env: { QODERCN_CONFIG_DIR: alias } }).ok).toBe(true);
    const groups = JSON.parse(readFileSync(join(real, "settings.json"), "utf8")).hooks.UserPromptSubmit;
    expect(groups).toHaveLength(1);
    // Status recognizes the alias registration for display, without recording it as Qoder CN's.
    expect(inspectAdvisorMcpClientStatus("qoder-cn", { advisor: { enabled: true } } as Pick<OcxConfig, "advisor">, { homeDir: home, configDir, env: { QODERCN_CONFIG_DIR: alias } }).hooksMounted).toBe(true);
  });
  test("cleanup intent is written before ownership is released, so a failed handoff can be finished later", () => {
    const home = tempHome("ocx-advisor-handoff-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "commandcode");
    const opts = { homeDir: home, configDir, env: { COMMANDCODE_CONFIG_DIR: dir } };
    expect(mountAdvisorMcpForClient("commandcode", opts).ok).toBe(true);
    const queue = join(configDir, "advisor-pending-cleanup.json");
    mkdirSync(queue);
    expect(() => unmountAdvisorMcpForClient("commandcode", opts)).toThrow();
    expect(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    rmSync(queue, { recursive: true, force: true });
    expect(unmountAdvisorMcpForClient("commandcode", opts).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a recorded skill that cannot be read stays queued and is removed once readable", () => {
    const home = tempHome("ocx-advisor-unreadable-skill-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "qoder");
    const opts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: dir } };
    expect(mountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    const skill = join(dir, "skills", "opencodex-advisor", "SKILL.md");
    chmodSync(skill, 0o000);
    try {
      const first = unmountAdvisorMcpForClient("qoder", opts);
      expect(first.ok).toBe(false);
      expect(first.error).toContain("Could not read");
      expect(existsSync(skill)).toBe(true);
    } finally {
      chmodSync(skill, 0o644);
    }
    expect(unmountAdvisorMcpForClient("qoder", opts).ok).toBe(true);
    expect(existsSync(skill)).toBe(false);
  });
  test("a move keeps the old directory's entry while another selected client still targets it", () => {
    const home = tempHome("ocx-advisor-move-protected-");
    const configDir = join(home, ".opencodex");
    const oldDir = join(home, "dir-a");
    const newDir = join(home, "dir-b");
    expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: { QODER_CONFIG_DIR: oldDir } }).ok).toBe(true);
    // The user edits the shared skill, so Qoder CN, selected at the old directory, refuses to mount.
    appendFileSync(join(oldDir, "skills", "opencodex-advisor", "SKILL.md"), "\nMy note.\n");
    const selected = { advisor: { enabled: true, model: "fixture/m", contextSharingConsent: "v1", mcpClients: ["qoder", "qoder-cn"] } } as unknown as OcxConfig;
    const sync = syncAdvisorMcpClients(selected, { homeDir: home, configDir, env: { QODER_CONFIG_DIR: newDir, QODERCN_CONFIG_DIR: oldDir } });
    expect(sync.errors.some(error => error.clientId === "qoder-cn")).toBe(true);
    expect(JSON.parse(readFileSync(join(oldDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
    expect(JSON.parse(readFileSync(join(newDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeDefined();
  });
  test("deselecting a client whose config cannot be parsed queues its recorded entry and reports it", () => {
    const home = tempHome("ocx-advisor-deselect-malformed-");
    const configDir = join(home, ".opencodex");
    const dir = join(home, "commandcode");
    const opts = { homeDir: home, configDir, env: { COMMANDCODE_CONFIG_DIR: dir } };
    expect(mountAdvisorMcpForClient("commandcode", opts).ok).toBe(true);
    const mcpPath = join(dir, "mcp.json");
    const valid = readFileSync(mcpPath, "utf8");
    writeFileSync(mcpPath, "{ not json");
    const sync = syncAdvisorMcpClients({ advisor: { enabled: false } }, opts);
    expect(sync.errors.some(error => error.clientId === "commandcode" && error.message.includes("invalid JSON"))).toBe(true);
    writeFileSync(mcpPath, valid);
    expect(syncAdvisorMcpClients({ advisor: { enabled: false } }, opts).errors).toEqual([]);
    expect(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toBeUndefined();
  });
  test("a user edit at the old recorded path is kept, and a removed old file only drops the record", () => {
    const home = tempHome("ocx-advisor-stale-path-edited-");
    const configDir = join(home, ".opencodex");
    const oldDir = join(home, "old-qoder");
    const newDir = join(home, "new-qoder");
    const oldOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: oldDir } };
    const newOpts = { homeDir: home, configDir, env: { QODER_CONFIG_DIR: newDir } };
    const record = join(configDir, "advisor-mcp-entries.json");
    expect(mountAdvisorMcpForClient("qoder", oldOpts).ok).toBe(true);
    const edited = JSON.parse(readFileSync(join(oldDir, "settings.json"), "utf8"));
    edited.mcpServers[ADVISOR_MCP_SERVER_NAME] = { command: "edited-by-user" };
    writeFileSync(join(oldDir, "settings.json"), JSON.stringify(edited));
    expect(unmountAdvisorMcpForClient("qoder", newOpts).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(oldDir, "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toEqual({ command: "edited-by-user" });
    expect(JSON.parse(readFileSync(record, "utf8")).qoder).toBeUndefined();
    expect(mountAdvisorMcpForClient("qoder", oldOpts).ok).toBe(false);
    const fresh = join(home, "fresh-qoder");
    expect(mountAdvisorMcpForClient("qoder", { ...oldOpts, env: { QODER_CONFIG_DIR: fresh } }).ok).toBe(true);
    rmSync(fresh, { recursive: true, force: true });
    expect(unmountAdvisorMcpForClient("qoder", newOpts).ok).toBe(true);
    expect(JSON.parse(readFileSync(record, "utf8")).qoder).toBeUndefined();
  });
  test("an identical opencodex-advisor entry OpenCodex never recorded is used but never deleted", () => {
    const home = tempHome("ocx-advisor-identical-");
    const configDir = join(home, ".opencodex");
    const settingsPath = join(home, ".qoder", "settings.json");
    // Learn the exact bytes OpenCodex writes from a separate home, then plant them unrecorded.
    const probe = tempHome("ocx-advisor-probe-");
    expect(mountAdvisorMcpForClient("qoder", { homeDir: probe, configDir, env: {}, execPath: "/same/bun" }).ok).toBe(true);
    removeTreeWithRetry(join(configDir, "advisor-mcp-entries.json"));
    const entry = JSON.parse(readFileSync(join(probe, ".qoder", "settings.json"), "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME];
    mkdirSync(join(home, ".qoder"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ mcpServers: { [ADVISOR_MCP_SERVER_NAME]: entry } }, null, 2) + "\n");
    expect(mountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {}, execPath: "/same/bun" }).ok).toBe(true);
    expect(existsSync(join(configDir, "advisor-mcp-entries.json"))
      && JSON.parse(readFileSync(join(configDir, "advisor-mcp-entries.json"), "utf8")).qoder).toBeFalsy();
    unmountAdvisorMcpForClient("qoder", { homeDir: home, configDir, env: {}, execPath: "/same/bun" });
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).mcpServers[ADVISOR_MCP_SERVER_NAME]).toEqual(entry);
  });});

describe("Advisor stream completion", () => {
  const input = { parsed: parseRequest({ model: "worker", input: [{ role: "user", content: "Fix it" }] }), workerIdentity: "worker", advisorModel: "expert", reason: "manual" as const };
  async function consultWith(events: string[]) {
    const body = events.map(event => "data: " + event + "\n\n").join("");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body, { headers: { "content-type": "text/event-stream" } }) });
    try { return await consultAdvisor(input, {}, "medium", 5_000, undefined, "http://127.0.0.1:" + server.port); } finally { server.stop(true); }
  }
  const delta = (text: string, finish: string | null = null) => JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: finish }] });

  test("a stream that ends without a terminal signal is not finished advice", async () => {
    expect(await consultWith([delta("Half of the ")])).toMatchObject({ ok: false, error: "advisor stream ended before completion" });
  });
  test("a malformed event inside a stream fails the consultation", async () => {
    expect(await consultWith([delta("Check "), "{not json", delta("the lock", "stop"), "[DONE]"])).toMatchObject({ ok: false, error: "advisor returned non-JSON" });
  });
  test("a finish_reason or [DONE] completes the stream", async () => {
    expect(await consultWith([delta("Check the lock.", "stop")])).toMatchObject({ ok: true, advice: "Check the lock." });
    expect(await consultWith([delta("Check the lock."), "[DONE]"])).toMatchObject({ ok: true, advice: "Check the lock." });
  });
});

test("external failures discourage repeated worker calls while an explicit retry remains callable", async () => {
  const config = { port: 10100, providers: {}, advisor: { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1" } } as OcxConfig;
  const request = { question: "help", taskId: "external-task" };
  const first = await runExternalAdvisorConsult(config, request, { consultFn: async () => ({
    ok: false, advice: "", error: "advisor HTTP 429", backoffMs: 3_600_000, advisorModel: "expert/gpt-6-astra", durationMs: 1,
  }) });
  expect(first.body.content).toContain("Skip repeat Advisor calls and failure updates");
  const retry = await runExternalAdvisorConsult(config, request, { consultFn: async () => ({
    ok: true, advice: "recovered", advisorModel: "expert/gpt-6-astra", durationMs: 1,
  }) });
  expect(retry.body.advice).toBe("recovered");
});

test("a failed MCP consultation keeps its retry window across polls and charges only new attempts", async () => {
  const config = { port: 10100, providers: {}, advisor: {
    enabled: true, model: "expert/model", policy: "adaptive", maxConsultationsPerTask: 2, contextSharingConsent: "v1",
  } } as unknown as OcxConfig;
  const request = { question: "check", budgetId: "retry-window" };
  let now = Date.UTC(2026, 0, 1);
  let sends = 0;
  const budget = createAdvisorTaskBudget(join(tempHome("ocx-advisor-retry-"), "budget.sqlite"));
  const deps = { budget, now: () => now, consultFn: async () => {
    sends++;
    now += 250;
    return { ok: false, advice: "", error: "advisor HTTP 401", backoffMs: 3_600_000, advisorModel: "expert/model", durationMs: 250 };
  } };
  const failure = await runExternalAdvisorConsult(config, request, deps);
  expect(failure.status).toBe(502);
  expect(failure.body.error).toEqual({ code: "advisor_failed", message: "advisor HTTP 401" });
  expect(failure.body.backoffMs).toBe(3_600_000);
  expect(failure.body.backoffStartedAt).toBe(now);
  const id = String(failure.body.consultationId);
  now += 10_000;
  const polled = await runExternalAdvisorConsult(config, { consultationId: id }, deps);
  expect(polled).toEqual(failure);
  const mcp = await callAdvisorConsultApi({ consultationId: id }, {
    baseUrl: "http://proxy.test",
    fetchImpl: (async () => Response.json(polled.body, { status: polled.status })) as typeof fetch,
  });
  expect(mcp.isError).toBe(true);
  const text = mcp.content[0]?.text;
  expect(text).toContain("2026-01-01T01:00:00.250Z");
  expect(text).toContain("Check the Advisor provider account and local proxy authentication");
  expect(text).toContain("Skip repeat Advisor calls");
  now = Number(failure.body.backoffStartedAt) + 30 * 60_000;
  const expired = await runExternalAdvisorConsult(config, { consultationId: id }, deps);
  expect(expired.status).toBe(404);
  expect(expired.body.error).toMatchObject({ code: "consultation_not_found" });
  expect(sends).toBe(1);
  expect((await runExternalAdvisorConsult(config, request, deps)).status).toBe(502);
  expect((await runExternalAdvisorConsult(config, request, deps)).body.error).toMatchObject({ code: "advisor_budget_exhausted" });
  expect(sends).toBe(2);
});

test("external retry guidance preserves longer delays and handles a deadline outside the Date range", async () => {
  const config = { port: 10100, providers: {}, advisor: { enabled: true, model: "expert/model", contextSharingConsent: "v1" } } as OcxConfig;
  const now = Date.UTC(2026, 0, 1);
  const fail = async (backoffMs?: number) => runExternalAdvisorConsult(config, { question: "check" }, {
    now: () => now,
    consultFn: async () => ({ ok: false, advice: "", error: "advisor HTTP 429", backoffMs, advisorModel: "expert/model", durationMs: 1 }),
  });
  const longer = await fail(7_200_000);
  expect(longer.body.backoffMs).toBe(7_200_000);
  expect(longer.body.content).toContain("2026-01-01T02:00:00.000Z");
  expect(longer.body.content).not.toContain("proxy authentication");
  const huge = await fail(Number.MAX_SAFE_INTEGER - now);
  expect(huge.body.backoffMs).toBe(Number.MAX_SAFE_INTEGER - now);
  expect(huge.body.content).toContain("seconds from the failure");
  expect(huge.body.content).not.toContain("Invalid Date");
  const noHint = await fail();
  expect(noHint.body).not.toHaveProperty("backoffMs");
  expect(noHint.body).not.toHaveProperty("backoffStartedAt");
  expect(noHint.body.content).not.toContain("retry window");
});

test("completed consultations stay pollable for their retention; a full store reports its capacity", async () => {
  const config = { port: 10100, providers: {}, advisor: { enabled: true, model: "expert/gpt-6-astra", contextSharingConsent: "v1" } } as unknown as OcxConfig;
  const consultFn = async () => ({ ok: true, advice: "done", advisorModel: "expert/gpt-6-astra", durationMs: 1 });
  const ids: string[] = [];
  for (let index = 0; index < 32; index++) {
    const started = await runExternalAdvisorConsult(config, { question: "question " + index, waitMs: 240_000 }, { consultFn });
    expect(started.status).toBe(200);
    ids.push(String(started.body.consultationId));
  }
  const full = await runExternalAdvisorConsult(config, { question: "one more", waitMs: 240_000 }, { consultFn });
  expect(full.status).toBe(429);
  expect((full.body.error as { code: string }).code).toBe("advisor_capacity_exceeded");
  const message = (full.body.error as { message: string }).message;
  expect(message).toContain("retained consultations");
  expect(message).toContain("earliest expiry");
  expect(message).not.toContain("active consultation completes");
  const first = await runExternalAdvisorConsult(config, { consultationId: ids[0], waitMs: 0 }, { consultFn });
  expect(first.status).toBe(200);
});
