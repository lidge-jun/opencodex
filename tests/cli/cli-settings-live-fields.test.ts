import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getDefaultConfig } from "../../src/config";
import { handleSystemCommand } from "../../src/cli/system-command";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { handleConfigRoutes } from "../../src/server/management/config-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome, output: ReturnType<typeof spyOn>, errors: ReturnType<typeof spyOn>, network: ReturnType<typeof spyOn>;
let token: string | undefined;
beforeEach(() => {
  home = createTempHome("ocx-live-settings-"); token = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  output = spyOn(console, "log").mockImplementation(() => {}); errors = spyOn(console, "error").mockImplementation(() => {});
  network = spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("Network forbidden"); });
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled(); network.mockRestore(); output.mockRestore(); errors.mockRestore();
  if (token === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN; else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = token;
  home.remove();
});

type Call = { method: string; body: Record<string, unknown> | null };
type Reply = (call: Call, answer: () => Promise<Response>) => Response | Promise<Response>;

/** The real settings route behind the CLI's transport, with persistence and catalog work stubbed. */
function proxy(reply: Reply = (_call, answer) => answer()) {
  const config = getDefaultConfig();
  const calls: Call[] = [];
  let saves = 0, resolutions = 0;
  const serve = async (method: string, body: string | null): Promise<Response> => {
    const url = new URL("http://localhost/api/settings");
    const req = new Request(url, body === null ? { method } : { method, headers: { "content-type": "application/json" }, body });
    const response = await handleConfigRoutes({ url, req, config, version: "test",
      deps: { saveConfigPreservingClaudeCode: () => { saves++; } },
      convergeCodexCatalog: async () => ({ status: "committed", changed: true, degraded: false, notices: [] }),
    } as unknown as ManagementContext);
    return response!;
  };
  const deps: RuntimeApiDeps = {
    findLiveProxy: async () => ({ pid: null, port: 15100 + ++resolutions, source: "runtime" }),
    fetchImpl: async (input, init) => {
      expect(new URL(String(input)).pathname).toBe("/api/settings");
      expect(new URL(String(input)).port).toBe("15101"); expect(init?.redirect).toBe("error");
      const method = init?.method ?? "GET", body = init?.body ? String(init.body) : null;
      const call: Call = { method, body: body === null ? null : JSON.parse(body) };
      calls.push(call);
      return reply(call, () => serve(method, body));
    },
  };
  return { config, calls, deps, saves: () => saves, resolutions: () => resolutions,
    write: (body: unknown) => serve("PUT", JSON.stringify(body)),
    run: (...args: string[]) => { resolutions = 0; output.mockClear(); errors.mockClear(); return handleSystemCommand(["settings", ...args], deps); } };
}
const json = () => JSON.parse(output.mock.calls.flat().join("\n"));
const errorText = () => errors.mock.calls.flat().join("\n");

describe("live settings write the running proxy's configuration", () => {
  test("replay refusal retry and compaction instructions save without a preliminary read", async () => {
    const p = proxy();
    expect(await p.run("--replay-refusal-retryable", "on", "--compaction-instructions", "Keep paths\r\nand ids", "--json")).toBe(0);
    expect(p.calls).toEqual([{ method: "PUT", body: { replayRefusalRetryable: true, compactionAdditionalInstructions: "Keep paths\nand ids" } }]);
    expect(p.config).toMatchObject({ replayRefusalRetryable: true, compactionAdditionalInstructions: "Keep paths\nand ids" });
    expect(json()).toEqual({ ok: true, catalogRefreshPending: false,
      settings: { replayRefusalRetryable: true, compactionAdditionalInstructions: "Keep paths\nand ids" } });
    expect(await p.run("--compaction-instructions", "-", "--replay-refusal-retryable=off", "--json")).toBe(0);
    expect(p.config.compactionAdditionalInstructions).toBeUndefined();
    expect(json().settings).toEqual({ replayRefusalRetryable: false, compactionAdditionalInstructions: null });
  });

  test("Auto speed keeps the parts that were not named", async () => {
    const p = proxy();
    expect(await p.run("--auto-speed", "on", "--auto-speed-default", "auto", "--auto-speed-reserve", "10", "--json")).toBe(0);
    expect(p.calls.map(call => call.method)).toEqual(["PUT"]);
    expect(await p.run("--auto-speed-reserve", "0", "--json")).toBe(0);
    expect(p.calls.at(-1)?.body).toEqual({ autoSpeed: { enabled: true, quotaReservePercent: 0 } });
    expect(p.config.autoSpeed).toEqual({ enabled: true, defaultSpeed: "auto", quotaReservePercent: 0 });
    expect(json().settings.autoSpeed).toEqual({ enabled: true, defaultSpeed: "auto", quotaReservePercent: 0 });
  });

  test("the lock fallback pauses, edits and clears without losing other parts", async () => {
    const p = proxy();
    expect(await p.run("--main-account-hard-lock-fallback-model", "vendor/model", "--main-account-hard-lock-fallback-effort", "low", "--json")).toBe(0);
    expect(p.config.codexMainAccountHardLockFallback).toEqual({ model: "vendor/model", reasoningEffort: "low" });
    expect(await p.run("--main-account-hard-lock-fallback", "off", "--main-account-hard-lock-fallback-effort", "-", "--json")).toBe(0);
    expect(p.config.codexMainAccountHardLockFallback).toEqual({ enabled: false, model: "vendor/model" });
    expect(await p.run("--main-account-hard-lock-fallback", "clear", "--json")).toBe(0);
    expect(p.config.codexMainAccountHardLockFallback).toBeUndefined();
    expect(json().settings).toEqual({ codexMainAccountHardLockFallback: null });
  });

  test("reasoning retention keeps limits across a switch change and clears each one", async () => {
    const p = proxy();
    expect(await p.run("--reasoning-retention", "on", "--reasoning-retention-max-percent", "12.5", "--reasoning-retention-max-tokens", "5000", "--json")).toBe(0);
    expect(await p.run("--reasoning-retention", "off", "--reasoning-retention-max-tokens", "-", "--json")).toBe(0);
    expect(p.config.reasoningRetention).toEqual({ enabled: false, maxContextPercent: 12.5 });
    expect(await p.run("--reasoning-retention", "clear", "--json")).toBe(0);
    expect(p.config.reasoningRetention).toBeUndefined();
  });
});

describe("compaction recovery writes are conditional", () => {
  test("a partial edit reads the block, sends its revision and reports the new one", async () => {
    const p = proxy();
    expect(await p.run("--compaction-recovery", "on", "--compaction-recovery-model", "vendor/backup", "--json")).toBe(0);
    expect(p.calls.map(call => call.method)).toEqual(["GET", "PUT"]);
    expect(p.calls[1]?.body).toEqual({ compactionRecovery: { enabled: true, model: "vendor/backup" }, expectedCompactionRecoveryRevision: expect.any(String) });
    const first = json().settings;
    expect(first).toEqual({ compactionRecovery: { enabled: true, model: "vendor/backup" }, compactionRecoveryRevision: expect.any(String) });
    expect(await p.run("--compaction-recovery-devin-invalid-argument", "on", "--expected-revision", first.compactionRecoveryRevision, "--json")).toBe(0);
    expect(p.config.compactionRecovery).toEqual({ enabled: true, model: "vendor/backup", allowDevinInvalidArgument: true });
    expect(json().settings.compactionRecoveryRevision).not.toBe(first.compactionRecoveryRevision);
    expect(await p.run("--compaction-recovery", "clear", "--json")).toBe(0);
    expect(p.config.compactionRecovery).toBeUndefined();
  });

  test("a save between the read and the write survives, and none of the command's fields are written", async () => {
    let raced = false;
    const other = { enabled: false, model: "other/choice" };
    const p = proxy(async (call, answer) => {
      if (call.method === "PUT" && !raced) { raced = true; expect((await p.write({ compactionRecovery: other })).status).toBe(200); }
      return answer();
    });
    expect(await p.run("--compaction-recovery", "on", "--compaction-recovery-model", "vendor/backup", "--show-codex-credits", "on", "--json")).toBe(5);
    expect(p.config.compactionRecovery).toEqual(other);
    expect(p.config.showCodexCredits).not.toBe(true);
    expect(p.saves()).toBe(1); expect(output).not.toHaveBeenCalled();
    expect(errorText()).toContain("nothing was written");
  });

  test("an outdated explicit revision is refused before any write", async () => {
    const p = proxy();
    expect(await p.run("--compaction-recovery", "clear", "--expected-revision", "outdated", "--json")).toBe(5);
    expect(p.calls.map(call => call.method)).toEqual(["GET"]); expect(p.saves()).toBe(0);
  });

  test("a proxy that reports no revision is never written to", async () => {
    const p = proxy(() => Response.json({ compactionRecovery: null }));
    expect(await p.run("--compaction-recovery", "clear", "--json")).toBe(1);
    expect(p.calls.map(call => call.method)).toEqual(["GET"]);
    expect(errorText()).toContain("does not report this setting");
  });
});

describe("invalid input exits 2 without a write", () => {
  test.each([
    ["--replay-refusal-retryable", "maybe"],
    ["--auto-speed", "clear"], ["--auto-speed-default", "fast"], ["--auto-speed-reserve", "100"], ["--auto-speed-reserve", "1.5"], ["--auto-speed-reserve", ""],
    ["--main-account-hard-lock-fallback", "maybe"], ["--main-account-hard-lock-fallback-model", "two words"],
    ["--main-account-hard-lock-fallback-effort", "enormous"], ["--main-account-hard-lock-fallback", "clear", "--main-account-hard-lock-fallback-model", "a/b"],
    ["--main-account-hard-lock-fallback-model", "-"], ["--compaction-recovery-model", "-"],
    ["--compaction-instructions", " "], ["--compaction-instructions", "x".repeat(8193)],
    ["--compaction-recovery", "maybe"], ["--compaction-recovery-model", "two words"], ["--compaction-recovery-devin-invalid-argument", "maybe"],
    ["--compaction-recovery", "clear", "--compaction-recovery-model", "a/b"],
    ["--expected-revision", "r1"], ["--compaction-recovery", "off", "--expected-revision", ""],
    ["--reasoning-retention", "maybe"], ["--reasoning-retention-max-percent", "0"], ["--reasoning-retention-max-percent", "101"],
    ["--reasoning-retention-max-tokens", "0"], ["--reasoning-retention-max-tokens", "1e3"],
    ["--reasoning-retention", "clear", "--reasoning-retention-max-tokens", "5"],
    ["--auto-speed", "on", "--auto-speed", "off"], ["--auto-speed", "on", "--unknown"],
    ["--main-account-hard-lock-unlock", "short", "--auto-speed", "on"],
  ])("%s %s", async (...args) => {
    const p = proxy();
    expect(await p.run(...args.filter(arg => arg !== undefined), "--json")).toBe(2);
    expect(p.calls).toEqual([]); expect(p.resolutions()).toBe(0); expect(output).not.toHaveBeenCalled();
  });

  test.each([
    [["--compaction-recovery", "on"], "--compaction-recovery-model"],
    [["--compaction-recovery-model", "a/b"], "--compaction-recovery on or off"],
    [["--main-account-hard-lock-fallback", "off"], "--main-account-hard-lock-fallback-model"],
  ] as const)("%j needs a part that is not stored", async (args, missing) => {
    const p = proxy();
    expect(await p.run(...args, "--json")).toBe(2);
    expect(p.calls.map(call => call.method)).toEqual(["GET"]); expect(p.saves()).toBe(0);
    expect(errorText()).toContain(missing);
  });
});

test("a response that does not confirm the value stays unverified", async () => {
  const p = proxy(() => Response.json({ ok: true, catalogRefreshPending: false, compactionAdditionalInstructions: "older text", autoSpeed: { enabled: false, defaultSpeed: "inherit", quotaReservePercent: 5 } }));
  expect(await p.run("--compaction-instructions", "new text", "--auto-speed", "on", "--replay-refusal-retryable", "on", "--json")).toBe(1);
  expect(json().verification).toBe("unverified");
  expect(json().unverifiedFields.sort()).toEqual(["autoSpeed", "compactionAdditionalInstructions", "replayRefusalRetryable"]);
  expect(json().settings.compactionAdditionalInstructions).toBe("older text");
});
