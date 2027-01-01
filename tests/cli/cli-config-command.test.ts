import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const repoRoot = dirname(fileURLToPath(new URL("../../package.json", import.meta.url)));
const cliPath = join(repoRoot, "src", "cli", "index.ts");
const isolatedCodexHome = mkdtempSync(join(tmpdir(), "ocx-config-codex-home-"));
afterAll(() => removeTreeWithRetry(isolatedCodexHome));

setDefaultTimeout(SPAWN_BUDGET_MS);

function runCli(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    env: { ...process.env, CODEX_HOME: isolatedCodexHome, ...env },
    encoding: "utf8",
    timeout: SPAWN_BUDGET_MS - 5_000,
  });
}

function freshConfig() {
  const dir = mkdtempSync(join(tmpdir(), "ocx-config-"));
  const config = {
    port: 10100,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        proxy: "http://route_user:route_password@egress.test:3128",
      },
      blsc: {
        adapter: "openai-chat",
        baseUrl: "https://llmapi.blsc.cn",
        proxy: "direct",
        modelCosts: {
          "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
          "sk-abcdef1234567890": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
        },
      },
      nocreds: {
        adapter: "openai-chat",
        baseUrl: "https://nocreds.example",
        proxy: "http://127.0.0.1:7890",
      },
    },
    defaultProvider: "openai",
  };
  writeFileSync(join(dir, "config.json"), JSON.stringify(config), "utf8");
  return dir;
}

test.each(["set", "import", "unset"])("config %s repairs malformed provider limits on disk", async action => {
  const dir = freshConfig();
  try {
    const file = join(dir, "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    const rule = { provider: "openai", period: "month", limitUsd: 10, reserveUsd: 1 };
    const restored = join(dir, "restored.json");
    writeFileSync(restored, JSON.stringify({ ...config, providerSpendLimits: [rule] }));
    writeFileSync(file, JSON.stringify({ ...config, providerSpendLimits: [{ ...rule, limitUsd: 0 }] }));
    const args = action === "import" ? [restored, "--yes"]
      : action === "set" ? ["providerSpendLimits", JSON.stringify([rule])] : ["providerSpendLimits"];
    const result = runCli(["config", action, ...args, "--json"], { OPENCODEX_HOME: dir });
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).providerSpendLimits).toEqual(action === "unset" ? undefined : [rule]);
  } finally {
    await removeTreeWithRetry(dir);
  }
});

test("config unset can remove a provider policy with unknown fields without allowing partial edits", async () => {
  const dir = freshConfig();
  try {
    const file = join(dir, "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    const rule = { provider: "openai", period: "month", limitUsd: 10, reserveUsd: 1 };
    const original = JSON.stringify({ ...config, providerSpendLimits: [{ ...rule, futureField: true }] });
    writeFileSync(file, original);
    const run = (...args: string[]) => runCli(["config", ...args, "--json"], { OPENCODEX_HOME: dir });
    expect(run("unset", "providerSpendLimits.0.futureField").status).toBe(1);
    expect(run("set", "providerSpendLimits", JSON.stringify([rule])).status).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(run("unset", "providerSpendLimits").status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("providerSpendLimits");
    expect(run("set", "providerSpendLimits", JSON.stringify([rule])).status).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).providerSpendLimits).toEqual([rule]);
  } finally {
    await removeTreeWithRetry(dir);
  }
});

describe("ocx config display redaction", () => {
  test.each([
    "providers.openai.proxy ",
    "providers.openai.proxy.",
    "providers..openai. proxy .",
  ])("normalized proxy path %s keeps get and set output masked", (path) => {
    const dir = freshConfig();
    try {
      const get = runCli(["config", "get", path, "--json"], { OPENCODEX_HOME: dir });
      expect(get.status).toBe(0);
      expect(JSON.parse(get.stdout)).toBe("http://egress.test:3128/");
      expect(get.stdout + get.stderr).not.toContain("route_user");
      expect(get.stdout + get.stderr).not.toContain("route_password");

      const set = runCli([
        "config", "set", path,
        "http://next_user:next_password@egress.test:8080", "--json",
      ], { OPENCODEX_HOME: dir });
      expect(set.status).toBe(0);
      expect(JSON.parse(set.stdout).value).toBe("http://egress.test:8080/");
      expect(set.stdout + set.stderr).not.toContain("next_user");
      expect(set.stdout + set.stderr).not.toContain("next_password");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("provider proxy credentials stay masked in show, get, and set output", () => {
    const dir = freshConfig();
    const secret = "route_password";
    try {
      const show = runCli(["config", "show", "--json"], { OPENCODEX_HOME: dir });
      expect(show.status).toBe(0);
      expect(show.stdout).not.toContain(secret);
      const shown = JSON.parse(show.stdout).providers;
      // Credentialed URL: userinfo stripped, host/port kept for diagnostics.
      expect(shown.openai.proxy).toBe("http://egress.test:3128/");
      expect(show.stdout).not.toContain("route_user");
      expect(shown.blsc.proxy).toBe("direct");
      expect(shown.nocreds.proxy).toBe("http://127.0.0.1:7890");

      const get = runCli(["config", "get", "providers.openai.proxy"], { OPENCODEX_HOME: dir });
      expect(get.status).toBe(0);
      expect(get.stdout.trim()).toBe("http://egress.test:3128/");

      const getDirect = runCli(["config", "get", "providers.blsc.proxy"], { OPENCODEX_HOME: dir });
      expect(getDirect.status).toBe(0);
      expect(getDirect.stdout.trim()).toBe("direct");

      const set = runCli([
        "config", "set", "providers.openai.proxy",
        "http://next_user:next_password@egress.test:8080", "--json",
      ], { OPENCODEX_HOME: dir });
      expect(set.status).toBe(0);
      expect(set.stdout).not.toContain("next_password");
      expect(JSON.parse(set.stdout).value).toBe("http://egress.test:8080/");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("#8319: a key the running proxy reads only at startup says a restart is needed", () => {
    const dir = freshConfig();
    try {
      const cors = runCli(["config", "set", "corsAllowOrigins", '["http://localhost:10100"]'], { OPENCODEX_HOME: dir });
      expect(cors.status).toBe(0);
      expect(cors.stdout).toContain("Set corsAllowOrigins.");
      expect(cors.stdout).toContain("restart");

      const hub = runCli(["config", "set", "hub", '{"managementPublicOrigin":"https://hub.test"}'], { OPENCODEX_HOME: dir });
      expect(hub.status).toBe(0);
      expect(hub.stdout).toContain("restart");
      const origin = runCli(["config", "set", "hub.managementPublicOrigin", '"https://hub2.test"'], { OPENCODEX_HOME: dir });
      expect(origin.status).toBe(0);
      expect(origin.stdout).toContain("restart");
      const ingress = runCli(["config", "set", "hub.managementIngress", '{"enabled":false}'], { OPENCODEX_HOME: dir });
      expect(ingress.status).toBe(0);
      expect(ingress.stdout).toContain("restart");
      for (const args of [["set", "codexAuthMethod", '"device-only"'], ["unset", "codexAuthMethod"]]) {
        const login = runCli(["config", ...args], { OPENCODEX_HOME: dir });
        expect(login.status).toBe(0);
        expect(login.stdout).toContain("restart");
      }

      // The JSON payload keeps its shape; the note is for people reading the terminal.
      const json = runCli(["config", "set", "corsAllowOrigins", '["http://localhost:9999"]', "--json"], { OPENCODEX_HOME: dir });
      expect(json.status).toBe(0);
      expect(Object.keys(JSON.parse(json.stdout)).sort()).toEqual(["ok", "path", "value"]);

      // Nothing is said for an unchanged value or for an unrelated key.
      const again = runCli(["config", "set", "corsAllowOrigins", '["http://localhost:9999"]'], { OPENCODEX_HOME: dir });
      expect(again.stdout).not.toContain("restart");
      const other = runCli(["config", "set", "defaultProvider", '"blsc"'], { OPENCODEX_HOME: dir });
      expect(other.status).toBe(0);
      expect(other.stdout).not.toContain("restart");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("config show --json never prints secret-shaped modelCosts keys", () => {
    const dir = freshConfig();
    try {
      const result = runCli(["config", "show", "--json"], { OPENCODEX_HOME: dir });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("sk-abcdef1234567890");
      const parsed = JSON.parse(result.stdout);
      expect(parsed.providers.blsc.modelCosts).toEqual({
        "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
      });
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("config get providers.<name>.modelCosts --json drops secret-shaped keys", () => {
    const dir = freshConfig();
    try {
      const result = runCli(["config", "get", "providers.blsc.modelCosts", "--json"], { OPENCODEX_HOME: dir });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("sk-abcdef1234567890");
      const parsed = JSON.parse(result.stdout);
      expect(parsed).toEqual({
        "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
      });
    } finally {
      removeTreeWithRetry(dir);
    }
  });
});


test.each([false, true])("raw config export to stdout JSON=%s remains the config document", json => {
  const dir = freshConfig();
  try {
    const result = runCli(["config", "export", "-", ...(json ? ["--json"] : [])], { OPENCODEX_HOME: dir });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const config = JSON.parse(result.stdout);
    expect(config.providers.openai.proxy).toBe("http://route_user:route_password@egress.test:3128");
    expect(config.ok).toBeUndefined();
  } finally { removeTreeWithRetry(dir); }
});

test("config export and import preserve a reasoning choice and reject a malformed mark", () => {
  const dir = freshConfig();
  const configPath = join(dir, "config.json");
  const exportedPath = join(dir, "export.json");
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.providers.blsc.modelReasoningEfforts = { model: ["low", "high"] };
    config.providers.blsc.userReasoningEffortModels = ["model"];
    writeFileSync(configPath, JSON.stringify(config));
    expect(runCli(["config", "export", exportedPath], { OPENCODEX_HOME: dir }).status).toBe(0);
    delete config.providers.blsc.userReasoningEffortModels;
    writeFileSync(configPath, JSON.stringify(config));
    expect(runCli(["config", "import", exportedPath, "--yes"], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toEqual(["model"]);
    const invalid = JSON.parse(readFileSync(exportedPath, "utf8"));
    invalid.providers.blsc.userReasoningEffortModels = [42];
    writeFileSync(exportedPath, JSON.stringify(invalid));
    expect(runCli(["config", "import", exportedPath, "--yes"], { OPENCODEX_HOME: dir }).status).not.toBe(0);
  } finally { removeTreeWithRetry(dir); }
});

test("config set marks an explicit reasoning ladder and unset clears its mark", () => {
  const dir = freshConfig();
  const configPath = join(dir, "config.json");
  try {
    const levels = JSON.stringify({ model: ["low", "high"], other: ["high"] });
    expect(runCli(["config", "set", "providers.blsc.modelReasoningEfforts", levels], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toEqual(["model", "other"]);
    expect(runCli(["config", "unset", "providers.blsc.modelReasoningEfforts.model"], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toEqual(["other"]);
    expect(runCli(["config", "set", "providers.blsc.modelReasoningEfforts.model", '["low","high"]'], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toEqual(["other", "model"]);
    // A whole field or row written back marks only the lists that changed.
    const unmarked = JSON.parse(readFileSync(configPath, "utf8"));
    delete unmarked.providers.blsc.userReasoningEffortModels;
    writeFileSync(configPath, JSON.stringify(unmarked));
    const edited = { ...unmarked.providers.blsc.modelReasoningEfforts, other: ["low"] };
    expect(runCli(["config", "set", "providers.blsc.modelReasoningEfforts", JSON.stringify(edited)], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toEqual(["other"]);
    expect(runCli(["config", "set", "providers.blsc", JSON.stringify({ ...unmarked.providers.blsc, modelReasoningEfforts: edited })], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toEqual(["other"]);
    // A new row with the preset's own lists holds no user choice, and only the edited list is one.
    const preset = providerConfigSeed(getProviderRegistryEntry("deepseek")!);
    const addPreset = (lists: unknown) => runCli(["config", "set", "providers.deepseek",
      JSON.stringify({ ...preset, apiKey: "fixture", modelReasoningEfforts: lists })], { OPENCODEX_HOME: dir }).status;
    expect(addPreset(preset.modelReasoningEfforts)).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.deepseek.userReasoningEffortModels).toBeUndefined();
    expect(runCli(["config", "unset", "providers.deepseek"], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(addPreset({ ...preset.modelReasoningEfforts, "deepseek-v4-pro": ["low"] })).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.deepseek.userReasoningEffortModels).toEqual(["deepseek-v4-pro"]);
    // Setting the field on a row that saved no lists is a choice, even with the preset's values.
    expect(runCli(["config", "unset", "providers.deepseek.modelReasoningEfforts"], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(runCli(["config", "set", "providers.deepseek.modelReasoningEfforts", JSON.stringify(preset.modelReasoningEfforts)], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.deepseek.userReasoningEffortModels)
      .toEqual(Object.keys(preset.modelReasoningEfforts!));
    expect(runCli(["config", "unset", "providers.blsc.modelReasoningEfforts"], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).providers.blsc.userReasoningEffortModels).toBeUndefined();
  } finally { removeTreeWithRetry(dir); }
});


test("config validate stdin exits 1 with a single JSON failure payload", () => {
  const dir = freshConfig();
  try {
    const result = spawnSync(process.execPath, [cliPath, "config", "validate", "-", "--json"], {
      cwd: repoRoot,
      env: { ...process.env, OPENCODEX_HOME: dir, CODEX_HOME: isolatedCodexHome },
      encoding: "utf8", input: '{"port":"invalid"}', timeout: SPAWN_BUDGET_MS - 5_000,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
    expect(result.stderr).toBe("");
  } finally { removeTreeWithRetry(dir); }
});

test("config validate warns when the installed Codex login policy falls back to auto", () => {
  const dir = freshConfig();
  try {
    const path = join(dir, "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...config, codexAuthMethod: "DEVICE-ONLY" }));
    const result = runCli(["config", "validate", "--json"], { OPENCODEX_HOME: dir });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      warnings: [expect.stringContaining('codexAuthMethod ignored: using "auto"')],
    });
    expect(result.stdout + result.stderr).not.toContain("DEVICE-ONLY");
  } finally {
    removeTreeWithRetry(dir);
  }
});

test.each(["auto", "DEVICE-ONLY"])("config validate only reports the fixed policy warning for %s", codexAuthMethod => {
  const dir = freshConfig();
  try {
    const path = join(dir, "config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    const fakeSecret = "fixture-secret-url-fragment";
    config.providers.nocreds.baseUrl = `https://nocreds.example/{${fakeSecret}}`;
    writeFileSync(path, JSON.stringify({ ...config, codexAuthMethod }));

    const result = runCli(["config", "validate", "--json"], { OPENCODEX_HOME: dir });
    expect(result.status).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(fakeSecret);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      source: path,
      ...(codexAuthMethod === "auto" ? {} : {
        warnings: ['codexAuthMethod ignored: using "auto" for Codex pool logins. Expected "auto", "device-only", or omission.'],
      }),
    });
  } finally {
    removeTreeWithRetry(dir);
  }
});

test.each(["set", "normalized set", "import"])("config %s cannot enter plaintext mode without the dedicated transition", action => {
  const dir = freshConfig();
  const configPath = join(dir, "config.json");
  const importPath = join(dir, "restore.json");
  try {
    const before = readFileSync(configPath, "utf8");
    const candidate = { ...JSON.parse(before), multiAgentMode: "v2-plaintext", plaintextV2AgentMessages: true };
    writeFileSync(importPath, JSON.stringify(candidate));
    const args = action === "import" ? ["import", importPath, "--yes"]
      : ["set", action === "normalized set" ? " . multiAgentMode . " : "multiAgentMode", "v2-plaintext"];
    const refused = runCli(["config", ...args, "--json"], { OPENCODEX_HOME: dir });
    expect(refused.status).toBe(2);
    expect(refused.stdout + refused.stderr).toContain("ocx v2 mode v2-plaintext --acknowledge-plaintext-agent-messages");
    expect(readFileSync(configPath, "utf8")).toBe(before);

    // A previously acknowledged mode remains editable/restorable without a new transition.
    writeFileSync(configPath, JSON.stringify(candidate));
    const repeated = runCli(["config", ...args, "--json"], { OPENCODEX_HOME: dir });
    expect(repeated.status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({
      multiAgentMode: "v2-plaintext", plaintextV2AgentMessages: true,
    });
    expect(runCli(["config", "set", "port", "10123", "--json"], { OPENCODEX_HOME: dir }).status).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf8")).port).toBe(10123);

    expect(runCli(["config", "unset", "multiAgentMode", "--json"], { OPENCODEX_HOME: dir }).status).toBe(0);
    const exited = JSON.parse(readFileSync(configPath, "utf8"));
    expect(exited.multiAgentMode).toBeUndefined();
    expect(exited.plaintextV2AgentMessages).toBe(true);
    expect(runCli(["config", "set", "multiAgentMode", "v2", "--json"], { OPENCODEX_HOME: dir }).status).toBe(0);
  } finally { removeTreeWithRetry(dir); }
});

test("config import cannot add a plaintext model entry without the dedicated transition (#8953)", () => {
  const dir = freshConfig();
  const configPath = join(dir, "config.json");
  const importPath = join(dir, "restore.json");
  try {
    const before = readFileSync(configPath, "utf8");
    const candidate = { ...JSON.parse(before), multiAgentModeByModel: { "gpt-6.2-sol": "v2-plaintext", "xai/grok-4.7": "v1" } };
    writeFileSync(importPath, JSON.stringify(candidate));
    const refused = runCli(["config", "import", importPath, "--yes", "--json"], { OPENCODEX_HOME: dir });
    expect(refused.status).toBe(2);
    expect(refused.stdout + refused.stderr).toContain("ocx v2 model-mode <model> v2-plaintext --acknowledge-plaintext-agent-messages");
    expect(readFileSync(configPath, "utf8")).toBe(before);

    // Entries that carry no plaintext consent restore as they are, and so does one already stored.
    writeFileSync(importPath, JSON.stringify({ ...JSON.parse(before), multiAgentModeByModel: { "xai/grok-4.7": "v1" } }));
    expect(runCli(["config", "import", importPath, "--yes", "--json"], { OPENCODEX_HOME: dir }).status).toBe(0);
    writeFileSync(configPath, JSON.stringify(candidate));
    writeFileSync(importPath, JSON.stringify(candidate));
    expect(runCli(["config", "import", importPath, "--yes", "--json"], { OPENCODEX_HOME: dir }).status).toBe(0);

    // A value the map cannot hold is refused by the write path rather than dropped.
    writeFileSync(importPath, JSON.stringify({ ...JSON.parse(before), multiAgentModeByModel: { "xai/grok-4.7": "default" } }));
    const invalid = runCli(["config", "import", importPath, "--yes", "--json"], { OPENCODEX_HOME: dir });
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout + invalid.stderr).toContain("multiAgentModeByModel");
  } finally { removeTreeWithRetry(dir); }
});

test("Auto speed rejects invalid set and import candidates without overwriting the saved settings", () => {
  const dir = freshConfig();
  try {
    const env = { OPENCODEX_HOME: dir };
    const path = join(dir, "config.json");
    const settings = { enabled: true, defaultSpeed: "auto", quotaReservePercent: 5 };
    const config = { ...JSON.parse(readFileSync(path, "utf8")), autoSpeed: settings };
    const before = JSON.stringify(config);
    writeFileSync(path, before);
    const restore = join(dir, "restore.json");
    writeFileSync(restore, JSON.stringify({ ...config, autoSpeed: { ...settings, quotaReservePercent: -1 } }));
    for (const args of [
      ["set", "autoSpeed.quotaReservePercent", "100"],
      ["set", "autoSpeed", JSON.stringify({ ...settings, defaultSpeed: "fast" })],
      ["import", restore, "--yes"],
    ]) {
      const refused = runCli(["config", ...args, "--json"], env);
      expect(refused.status).not.toBe(0);
      expect(refused.stdout + refused.stderr).toContain("schema_invalid: autoSpeed.");
      expect(readFileSync(path, "utf8")).toBe(before);
    }
    for (const value of [0, 99]) {
      const saved = runCli(["config", "set", "autoSpeed.quotaReservePercent", String(value), "--json"], env);
      expect(saved.status).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8")).autoSpeed).toEqual({ ...settings, quotaReservePercent: value });
    }
  } finally { removeTreeWithRetry(dir); }
});

test("ocx config validates, stores and displays the subscription reserve policy", () => {
  const dir = freshConfig();
  try {
    const env = { OPENCODEX_HOME: dir };
    const policy = { enabled: true, soft: 0.55, hard: 0.85, targets: ["blsc/deepseek-v4-flash"] };
    const set = runCli(["config", "set", "subscriptionReserve", JSON.stringify(policy), "--json"], env);
    expect(set.status).toBe(0);
    const get = runCli(["config", "get", "subscriptionReserve", "--json"], env);
    expect(get.status).toBe(0);
    expect(JSON.parse(get.stdout)).toEqual(policy);
    const invalid = runCli(["config", "set", "subscriptionReserve.hard", "0.5", "--json"], env);
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout + invalid.stderr).toContain("subscriptionReserve.hard");
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).subscriptionReserve).toEqual(policy);
  } finally {
    removeTreeWithRetry(dir);
  }
});
