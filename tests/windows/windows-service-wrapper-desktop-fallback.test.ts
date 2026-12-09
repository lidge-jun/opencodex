import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWindowsServiceScript, DESKTOP_RUNTIME_WAITS } from "../../src/service/windows-taskxml";
import { WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE } from "../../src/service/windows-wrapper-exit";
import { serviceLogPath } from "../../src/service/state";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const roots: string[] = [];
const tempRoot = () => { const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-wrapper-")); roots.push(dir); return dir; };
afterAll(() => { for (const dir of roots) removeTreeWithRetry(dir); });

const DESKTOP_ENTRY = {
  bun: "C:\\Program Files\\OpenCodex\\ocx.exe", bunRuntimeSource: "standalone" as const, cli: null,
  fallback: { bun: "C:\\npm\\opencodex\\node_modules\\bun\\bin\\bun.exe", cli: "C:\\npm\\opencodex\\src\\cli\\index.ts" },
};

describe("Desktop-runtime service wrapper (#8938)", () => {
  test("it launches the Desktop executable on its one launch line and keeps the package runtime as fallback", () => {
    const script = buildWindowsServiceScript(DESKTOP_ENTRY, 10100, []);
    const lines = script.split("\r\n");
    expect(lines.filter(line => line.startsWith('"%OCX_BUN%"'))).toEqual(['"%OCX_BUN%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1']);
    expect(lines).toContain('set "OCX_FALLBACK_BUN=C:\\npm\\opencodex\\node_modules\\bun\\bin\\bun.exe"');
    expect(lines).toContain('if not exist "%OCX_BUN%" goto desktop_missing');
    expect(lines).toContain(`if %OCX_DESKTOP_WAITS% GTR ${DESKTOP_RUNTIME_WAITS} goto fallback_run`);
    // The fallback's provenance is replaced as a pair, inside a setlocal that the next loop does not inherit.
    const start = lines.indexOf(":fallback_start");
    expect(lines.slice(start, start + 6)).toEqual([
      ":fallback_start", "setlocal", 'set "OCX_BUN_RUNTIME_SOURCE=bundled"', 'set "OCX_BUN_RUNTIME_PATH=%OCX_FALLBACK_BUN%"',
      '"%OCX_FALLBACK_BUN%" "%OCX_FALLBACK_CLI%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1', "endlocal & exit /b %ERRORLEVEL%",
    ]);
  });

  test("a package-runtime wrapper never carries a fallback, and a Desktop one without it is unchanged", () => {
    const pkg = buildWindowsServiceScript({ bun: "C:\\b\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\b\\index.ts", fallback: DESKTOP_ENTRY.fallback }, 10100, []);
    expect(pkg).not.toContain("OCX_FALLBACK");
    const plain = buildWindowsServiceScript({ ...DESKTOP_ENTRY, fallback: undefined }, 10100, []);
    expect(plain).not.toContain("OCX_FALLBACK");
    expect(plain).toContain('if not exist "%OCX_BUN%" goto bun_missing');
  });

  test.skipIf(process.platform !== "win32")("a missing Desktop executable is waited for, then the package runtime starts with its own provenance", () => {
    const dir = tempRoot();
    const marker = join(dir, "fallback.json");
    const cli = join(dir, "fake-cli.ts");
    writeFileSync(cli, [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), source: process.env.OCX_BUN_RUNTIME_SOURCE, path: process.env.OCX_BUN_RUNTIME_PATH, service: process.env.OCX_SERVICE }));`,
      `process.exit(${WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE});`,
    ].join("\n"));
    const wrapper = join(dir, "opencodex-service.cmd");
    writeFileSync(wrapper, buildWindowsServiceScript({
      bun: join(dir, "missing", "ocx.exe"), bunRuntimeSource: "standalone", cli: null,
      fallback: { bun: process.execPath, cli },
    }, 10199, [], { desktopRuntimeWaits: 1 }));
    // The sandboxed profile the generator rendered %USERPROFILE% against has to reach cmd.exe.
    const result = spawnSync("cmd.exe", ["/d", "/c", wrapper], { timeout: 60_000, encoding: "utf8", env: { ...process.env } });
    expect(result.status).toBe(0);
    expect(existsSync(marker)).toBe(true);
    const seen = JSON.parse(readFileSync(marker, "utf8"));
    expect(seen).toEqual({ argv: ["start", "--port", "10199"], source: "bundled", path: process.execPath, service: "1" });
    const log = readFileSync(serviceLogPath(), "utf8");
    expect(log).toContain("the OpenCodex Desktop runtime is missing");
    expect(log).toContain("starting the opencodex package runtime instead");
  }, 90_000);
});

