import { describe, expect, test } from "bun:test";

const modulePath = "../../src/providers/quota/agy-acp";
async function parse(value: unknown) {
  const mod = await import(modulePath).catch(() => undefined);
  return mod?.parseAgyUsage(value) ?? null;
}
const valid = { status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [
    { window: "5h", remaining_fraction: 1.2, reset_time: "1970-01-01T00:00:00Z" },
    { window: "weekly", remaining_fraction: -1, reset_time: "2026-12-04T04:22:19Z" },
    { window: "weekly", remaining_fraction: Infinity },
  ] },
] } } };
describe("agy usage parsing", () => {
  test("maps and clamps windows and ignores epoch resets", async () => {
    expect((await parse(valid))?.customWindows).toEqual([
      { label: "Gem", percent: 0 },
      { label: "Gem (Weekly)", percent: 100, resetAt: Date.parse("2026-12-04T04:22:19Z") },
    ]);
  });
  test("rejects answers that are not usage", async () => {
    for (const value of [null, { ...valid, status: "ERROR" }, { ...valid, num_turns: 1 },
      { ...valid, command: { ...valid.command, name: "other" } },
      { ...valid, command: { name: "usage", data: {} } }]) expect(await parse(value)).toBeNull();
  });
});

describe("agy usage runner", () => {
  test("old and unreadable versions never launch usage", async () => {
    const mod = await import(modulePath);
    expect(typeof mod.runAgyUsage).toBe("function");
    for (const version of ["1.5.19", undefined]) {
      let calls = 0;
      const result = await mod.runAgyUsage({ binary: process.execPath, version: async () => version, run: async () => { calls++; return ""; } });
      expect(result.ok).toBe(false);
      expect(result.detail).toBe(version ? "agy 1.5.19 < 1.5.20 — run agy update" : "agy CLI < 1.5.20 — run agy update");
      expect(calls).toBe(0);
    }
  });
  test("launches exact usage command with scoped profile environment", async () => {
    const mod = await import(modulePath);
    let captured: any;
    const result = await mod.runAgyUsage({ binary: process.execPath, version: async () => "1.5.20", profileEnv: { GEMINI_HOME: "/private/profile", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" }, hostEnv: { SECRET_TEST: "secret" }, run: async (...args: any[]) => { captured = args; return JSON.stringify(valid); } });
    expect(result.ok).toBe(true);
    expect(captured[1]).toEqual(["-p", "/usage", "--output-format", "json", "--print-timeout", "25s"]);
    expect(captured[2].env.GEMINI_HOME).toBe("/private/profile");
    expect(captured[2].env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
    expect(captured[2].env.SECRET_TEST).toBeUndefined();
  });
});

// The fake CLI is an extensionless shebang script; Windows cannot spawn one without a shell,
// so like the other real-process cases below this runs on POSIX. Windows child handling is
// covered by the injected-platform runAgyChild cases.
test.skipIf(process.platform === "win32")("quota dispatch probes an agy-acp adapter", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fetchProviderQuotaReports, clearProviderQuotaCache } = await import("../../src/providers/quota");
  const dir = mkdtempSync(join(tmpdir(), "agy-quota-test-"));
  const oldBin = process.env.OPENCODEX_AGY_BIN, oldHome = process.env.OPENCODEX_HOME;
  try {
    const bin = join(dir, "agy");
    writeFileSync(bin, `#!${process.execPath}\nif (process.argv[2] === "--version") console.log("1.5.20"); else console.log(${JSON.stringify(JSON.stringify(valid))});\n`);
    chmodSync(bin, 0o755);
    process.env.OPENCODEX_AGY_BIN = bin;
    process.env.OPENCODEX_HOME = dir;
    clearProviderQuotaCache();
    const config = { defaultProvider: "test-agy", providers: { "test-agy": { adapter: "agy-acp", baseUrl: "http://localhost" } } } as any;
    const result = await fetchProviderQuotaReports(config, true);
    expect(result.reports.find((row: any) => row.provider === "test-agy")?.quota.customWindows?.[0].label).toBe("Gem");
  } finally {
    if (oldBin === undefined) delete process.env.OPENCODEX_AGY_BIN; else process.env.OPENCODEX_AGY_BIN = oldBin;
    if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
    clearProviderQuotaCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("timeout reaps the CLI process and returns unavailable", async () => {
  if (process.platform === "win32") return;
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agy-quota-timeout-"));
  try {
    const bin = join(dir, "agy"), pidfile = join(dir, "pid");
    writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
    chmodSync(bin, 0o755);
    const mod = await import(modulePath);
    const result = await mod.runAgyUsage({ binary: bin, version: async () => "1.5.20", budgetMs: 500 });
    expect(result.ok).toBe(false);
    const pid = Number(readFileSync(pidfile, "utf8"));
    // The tree reaper confirms the exit, but Bun can emit it a moment before its own waitpid
    // collects the child, so the pid may briefly remain a zombie of this process (measured
    // 12/12 on macOS, gone within 10 ms). Dead means gone soon; a live child stays and fails.
    const deadline = Date.now() + 2_000;
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (alive() && Date.now() < deadline) await Bun.sleep(10);
    expect(alive()).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an old real executable never receives the usage command", async () => {
  if (process.platform === "win32") return;
  const { mkdtempSync, writeFileSync, chmodSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agy-quota-old-"));
  try {
    const bin = join(dir, "agy"), marker = join(dir, "usage-ran");
    writeFileSync(bin, `#!${process.execPath}\nif (process.argv[2] === "--version") console.log("1.5.19"); else require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    chmodSync(bin, 0o755);
    const mod = await import(modulePath);
    expect(await mod.runAgyUsage({ binary: bin })).toEqual({ ok: false, detail: "agy 1.5.19 < 1.5.20 — run agy update" });
    expect(existsSync(marker)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("a natural Windows exit keeps the answer without an unconfirmable tree reap", async () => {
  const { EventEmitter } = await import("node:events");
  const { runAgyChild } = await import(modulePath);
  const run = async (platform: NodeJS.Platform, exitCode: number | null) => {
    let reaped = 0;
    const stdout = new EventEmitter(), stderr = Object.assign(new EventEmitter(), { resume() {} });
    const stdin = Object.assign(new EventEmitter(), { end() {} });
    const child = Object.assign(new EventEmitter(), { pid: 4242, stdin, stdout, stderr });
    const spawn = () => { queueMicrotask(() => { stdout.emit("data", Buffer.from("{\"ok\":1}")); child.emit("close", exitCode); }); return child; };
    const output = await runAgyChild("agy", ["-p"], { cwd: "/tmp", env: {}, timeout: 1000 }, { spawn, platform, reap: async () => { reaped++; throw new Error("tree unconfirmed"); } }).catch(() => "threw");
    return { output, reaped };
  };
  expect(await run("win32", 0)).toEqual({ output: "{\"ok\":1}", reaped: 0 });
  expect(await run("linux", 0)).toEqual({ output: "threw", reaped: 1 });
});

test("a Windows child still running at the deadline is reaped", async () => {
  const { EventEmitter } = await import("node:events");
  const { runAgyChild } = await import(modulePath);
  let reaped = 0;
  const stdout = new EventEmitter(), stderr = Object.assign(new EventEmitter(), { resume() {} });
  const stdin = Object.assign(new EventEmitter(), { end() {} });
  const child = Object.assign(new EventEmitter(), { pid: 4243, stdin, stdout, stderr });
  const output = await runAgyChild("agy", ["-p"], { cwd: "/tmp", env: {}, timeout: 5 }, { spawn: () => child, platform: "win32", reap: async () => { reaped++; } });
  expect(output).toBeUndefined();
  expect(reaped).toBe(1);
});
test("concurrent usage probes share a flight only for the same network route", async () => {
  if (process.platform === "win32") return;
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agy-quota-flight-"));
  const oldBin = process.env.OPENCODEX_AGY_BIN;
  try {
    const bin = join(dir, "agy"), calls = join(dir, "calls");
    writeFileSync(bin, `#!${process.execPath}\nconst fs = require("node:fs");\nif (process.argv[2] === "--version") console.log("1.5.20");\nelse { fs.appendFileSync(${JSON.stringify(calls)}, "x"); setTimeout(() => console.log(${JSON.stringify(JSON.stringify(valid))}), 150); }\n`);
    chmodSync(bin, 0o755);
    process.env.OPENCODEX_AGY_BIN = bin;
    const { probeAgyUsage } = await import(modulePath);
    const count = () => existsSync(calls) ? readFileSync(calls, "utf8").length : 0;
    const same = await Promise.all([probeAgyUsage({ proxy: "http://127.0.0.1:9" }, dir), probeAgyUsage({ proxy: "http://127.0.0.1:9" }, dir)]);
    expect(same.map((r: any) => r.ok)).toEqual([true, true]);
    expect(count()).toBe(1);
    const different = await Promise.all([probeAgyUsage({ proxy: "http://127.0.0.1:9" }, dir), probeAgyUsage({ proxy: "http://127.0.0.1:10" }, dir), probeAgyUsage({ noProxy: ["example.test"] }, dir)]);
    expect(different.map((r: any) => r.ok)).toEqual([true, true, true]);
    expect(count()).toBe(4);
  } finally {
    if (oldBin === undefined) delete process.env.OPENCODEX_AGY_BIN; else process.env.OPENCODEX_AGY_BIN = oldBin;
    rmSync(dir, { recursive: true, force: true });
  }
});
test("an unconfirmed tree cleanup keeps the usage workspace", async () => {
  const { existsSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { AgyAcpTreeCleanupError } = await import("../../src/adapters/agy-acp/process");
  const mod = await import(modulePath);
  const home = mkdtempSync(join(tmpdir(), "agy-quota-home-"));
  try {
    for (const [error, kept] of [[new AgyAcpTreeCleanupError("linux"), true], [new Error("other"), false]] as const) {
      let cwd = "";
      const result = await mod.runAgyUsage({ binary: process.execPath, configDir: home, version: async () => "1.5.20", profileEnv: {}, run: async (_b: string, _a: string[], options: { cwd: string }) => { cwd = options.cwd; throw error; } });
      expect(result.ok).toBe(false);
      expect(existsSync(cwd)).toBe(kept);
      if (kept) rmSync(cwd, { recursive: true, force: true });
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("usage probes for one profile and binary never run concurrently", async () => {
  if (process.platform === "win32") return;
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "agy-quota-queue-"));
  const oldBin = process.env.OPENCODEX_AGY_BIN;
  try {
    const bin = join(dir, "agy"), calls = join(dir, "calls");
    writeFileSync(bin, `#!${process.execPath}\nconst fs = require("node:fs");\nif (process.argv[2] === "--version") console.log("1.5.20");\nelse { fs.appendFileSync(${JSON.stringify(calls)}, "s"); setTimeout(() => { fs.appendFileSync(${JSON.stringify(calls)}, "e"); console.log(${JSON.stringify(JSON.stringify(valid))}); }, 100); }\n`);
    chmodSync(bin, 0o755);
    process.env.OPENCODEX_AGY_BIN = bin;
    const { probeAgyUsage } = await import(modulePath);
    const results = await Promise.all([probeAgyUsage({ proxy: "http://127.0.0.1:11" }, dir), probeAgyUsage({ proxy: "http://127.0.0.1:12" }, dir), probeAgyUsage({ proxy: "http://127.0.0.1:12" }, dir)]);
    expect(results.map((r: any) => r.ok)).toEqual([true, true, true]);
    expect(readFileSync(calls, "utf8")).toBe("sese");
  } finally {
    if (oldBin === undefined) delete process.env.OPENCODEX_AGY_BIN; else process.env.OPENCODEX_AGY_BIN = oldBin;
    rmSync(dir, { recursive: true, force: true });
  }
});
