/**
 * The scheduled task of an installed Desktop runtime keeps the wrapper of the release that registered it. The probe
 * knows it only by its text. When it does not, the ownership is unknown, and updates and Codex config writes stop.
 * The fixtures are what the generator of v2.100.38 wrote. Never regenerate them from the current one.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectNativeCodexOwnership } from "../../src/integrations/native/ownership-preflight";
import { setTrustedWindowsSystemDirectoryResolverForTests } from "../../src/lib/windows-elevation";
import { inspectServiceManagerInstallation, type RawProbeRunner } from "../../src/service-manager-probe";
import { buildWindowsServiceScript, buildWindowsTaskXml } from "../../src/service/windows-taskxml";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";

const homes = { codexHome: "C:\\Users\\ws\\.codex", opencodexHome: "C:\\Users\\ws\\.opencodex" };
const PKG = "C:\\Users\\ws\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\opencodex\\";
const RUNTIME = { bun: "C:\\OpenCodex\\ocx.exe", bunRuntimeSource: "standalone", cli: null } as const;
const FALLBACK = { ...RUNTIME, fallback: { bun: PKG + "node_modules\\bun\\bin\\bun.exe", cli: PKG + "src\\cli\\index.ts" } } as const;
const released = (name: string) => readFileSync(fixturePath(name), "utf8").replace(/\r?\n/g, "\r\n");
const PLAIN = "windows-standalone-v2.100.38.cmd", WITH_FALLBACK = "windows-standalone-fallback-v2.100.38.cmd";

let root: string, saved: Record<string, string | undefined>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-released-wrapper-"));
  saved = { CODEX_HOME: process.env.CODEX_HOME, OPENCODEX_HOME: process.env.OPENCODEX_HOME };
  process.env.CODEX_HOME = homes.codexHome;
  process.env.OPENCODEX_HOME = homes.opencodexHome;
  const system32 = join(root, "System32");
  mkdirSync(system32);
  writeFileSync(join(system32, "schtasks.exe"), "");
  setTrustedWindowsSystemDirectoryResolverForTests(() => system32);
});
afterEach(() => {
  setTrustedWindowsSystemDirectoryResolverForTests(null);
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  removeTreeWithRetry(root);
});

function inspect(script: string) {
  const dir = join(root, ".opencodex"), wrapper = join(dir, "opencodex-service.cmd"), launcher = join(dir, "opencodex-service-launcher.vbs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(wrapper, script);
  writeFileSync(launcher, ["Set shell = CreateObject(\"WScript.Shell\")", 'shell.Run """' + wrapper + '""", 0, True'].join("\r\n"));
  const statePath = join(dir, "service-state.json"), xml = buildWindowsTaskXml(wrapper, launcher, undefined, "S-1-5-21-123");
  writeFileSync(join(dir, "opencodex-service-task.xml"), xml);
  writeFileSync(statePath, JSON.stringify({ version: 2, ...homes, backend: "scheduler", bunPath: RUNTIME.bun, cliPath: null }));
  const runRaw: RawProbeRunner = () => ({ status: 0, stdout: Buffer.from(xml), stderr: Buffer.alloc(0), timedOut: false, spawnFailed: false });
  const deps = { platform: "win32", home: root, runRaw, winswStatus: () => "nonexistent", statePaths: [statePath], configDir: dir, currentHomes: homes } as const;
  return [inspectServiceManagerInstallation(deps).kind, inspectNativeCodexOwnership(deps).ownership];
}

test.each([PLAIN, WITH_FALLBACK])("an installed wrapper of v2.100.38 stays ours: %s", name => {
  expect(inspect(released(name))).toEqual(["present", "owned"]);
  expect(inspect(released(name).replace(":loop\r\n", ":loop\r\necho foreign\r\n"))[0]).toBe("unknown");
});

test.each([[PLAIN, RUNTIME], [WITH_FALLBACK, FALLBACK]] as const)("the current wrapper is ours, and v2.100.38 recognizes it as well: %s", (name, entry) => {
  const script = buildWindowsServiceScript(entry, 10100, []);
  expect(inspect(script)).toEqual(["present", "owned"]);
  // That release compares everything after the environment with its own text.
  const flow = (text: string) => text.slice(text.indexOf('if exist "%OCX_API_TOKEN_FILE%" ('));
  expect(flow(script)).toBe(flow(released(name)));
});

test("the package wrapper with the startup selector is ours, for v2.100.38 as well", () => {
  const entry = { bun: PKG + "node_modules\\bun\\bin\\bun.exe", bunRuntimeSource: "bundled", cli: PKG + "src\\cli\\index.ts" } as const;
  const root = PKG.slice(0, -1);
  const script = buildWindowsServiceScript(entry, 10100, [], { selector: { home: homes.opencodexHome, root, installedBun: entry.bun, nodePath: "C:\\nodejs\\node.exe" } });
  expect(script).toContain("call :ocx_selector");
  expect(inspect(script)[0]).toBe("present");
  // That release looks for one launch line in the loop, one CLI and one Bun, and reads the last port.
  const lines = script.split("\r\n");
  expect(lines.filter(line => /^\s*"%OCX_BUN%"/i.test(line))).toEqual(['"%OCX_BUN%" "%OCX_CLI%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1']);
  for (const name of ["OCX_BUN", "OCX_CLI", "CODEX_HOME", "OPENCODEX_HOME"]) expect(lines.filter(line => new RegExp("^\\s*@?set\\s+\"?" + name + "=", "i").test(line))).toHaveLength(1);
  expect([...script.matchAll(/start --port (\d{1,5})(?:\s|"|&|<|$)/gm)].map(match => match[1])).toEqual(["10100"]);
});
