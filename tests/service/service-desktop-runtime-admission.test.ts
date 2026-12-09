import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { admitServiceRuntime, assertSelectedRuntimeWritable, RuntimePreflightError } from "../../src/lib/bun-runtime-preflight";
import type { DurableBunRuntime } from "../../src/lib/bun-runtime";
import { installServiceSafely } from "../../src/service/orchestration";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { partAResult, partBResult } from "../helpers/windows-stop-caller-fixtures";

const NPM: DurableBunRuntime = { path: "C:\\npm\\bun.exe", source: "bundled", overrideEnv: "OPENCODEX_BUN_PATH" };
const DESKTOP: DurableBunRuntime = {
  path: "C:\\Program Files\\OpenCodex\\ocx.exe", source: "standalone", overrideEnv: "OPENCODEX_BUN_PATH",
  desktop: { dir: "C:\\Program Files\\OpenCodex", version: "2.100.5" }, fallback: NPM,
};
const roots: string[] = [];
const tempRoot = () => { const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-admission-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) removeTreeWithRetry(dir); });

describe("Desktop runtime admission (#8938)", () => {
  test("a Desktop selection runs the same write probe with BUN_BE_BUN set on that child only", () => {
    const config = tempRoot();
    const calls: { file: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
    const fake = ((file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      calls.push({ file, args, env: options.env });
      return { status: 0, stdout: "nonce-1:ok", stderr: "", pid: 1, output: [], signal: null };
    }) as unknown as typeof spawnSync;
    assertSelectedRuntimeWritable(DESKTOP, config, { platform: "win32", spawnSync: fake, nonce: () => "nonce-1" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe(DESKTOP.path);
    expect(calls[0]!.args[0]).toBe("-e");
    expect(calls[0]!.env?.BUN_BE_BUN).toBe("1");
    expect(process.env.BUN_BE_BUN).toBeUndefined();
    // The package runtime's probe inherits the environment unchanged.
    assertSelectedRuntimeWritable(NPM, config, { platform: "win32", spawnSync: fake, nonce: () => "nonce-1" });
    expect(calls[1]!.env).toBeUndefined();
  });

  test("any other foreign standalone executable is still refused before anything runs", () => {
    const config = tempRoot();
    let spawned = false;
    const fake = (() => { spawned = true; return { status: 0, stdout: "" }; }) as unknown as typeof spawnSync;
    const bare: DurableBunRuntime = { path: DESKTOP.path, source: "standalone", overrideEnv: "OPENCODEX_BUN_PATH" };
    expect(() => assertSelectedRuntimeWritable(bare, config, { platform: "win32", spawnSync: fake })).toThrow(RuntimePreflightError);
    expect(spawned).toBe(false);
  });

  test("a refused Desktop runtime falls back to the frozen package runtime; other refusals propagate", () => {
    const seen: string[] = [];
    const lines: string[] = [];
    const assert = (runtime: DurableBunRuntime) => {
      seen.push(runtime.path);
      if (runtime.source === "standalone") throw new RuntimePreflightError("protocol");
    };
    expect(admitServiceRuntime(DESKTOP, "C:\\o", { platform: "win32" }, assert, line => lines.push(line))).toEqual(NPM);
    expect(seen).toEqual([DESKTOP.path, NPM.path]);
    expect(lines.join("\n")).toContain("keeps this installation's runtime");
    // The package runtime itself refused: nothing else is tried.
    const refuseAll = () => { throw new RuntimePreflightError("create"); };
    expect(() => admitServiceRuntime(NPM, "C:\\o", { platform: "win32" }, refuseAll)).toThrow(RuntimePreflightError);
    expect(() => admitServiceRuntime(DESKTOP, "C:\\o", { platform: "win32" }, refuseAll)).toThrow(RuntimePreflightError);
    // Not a preflight refusal: it is not a reason to change runtimes.
    expect(() => admitServiceRuntime(DESKTOP, "C:\\o", { platform: "win32" }, () => { throw new Error("EIO"); })).toThrow("EIO");
  });

  test("a generic install hands the admitted runtime, not the refused selection, to the installer", async () => {
    let installed: DurableBunRuntime | undefined;
    await installServiceSafely("scheduler", runtime => { installed = runtime; }, {
      platform: "win32",
      configDir: () => tempRoot(),
      inspectSupervision: () => ({ kind: "none" }),
      selectRuntime: () => DESKTOP,
      assertRuntimeWritable: runtime => { if (runtime.source === "standalone") throw new RuntimePreflightError("timeout"); },
      windowsPartA: async () => partAResult("stopped"),
      windowsPartB: async () => partBResult("freed"),
      stopTrackedProxy: async () => {},
    });
    expect(installed).toEqual(NPM);
  });

  test.skipIf(process.platform !== "win32")("a real compiled executable is admitted through BUN_BE_BUN", () => {
    const dir = tempRoot();
    const entry = join(dir, "stub.ts");
    writeFileSync(entry, 'console.log("opencodex 0.0.1");\n');
    const exe = join(dir, "ocx.exe");
    const build = spawnSync(process.execPath, ["build", "--compile", entry, "--outfile", exe], { encoding: "utf8" });
    expect(build.status).toBe(0);
    const config = join(dir, "home");
    assertSelectedRuntimeWritable({ ...DESKTOP, path: exe }, config, { platform: "win32" });
    expect(existsSync(config)).toBe(true);
    expect(readdirSync(config)).toEqual([]);
  }, 120_000);
});

