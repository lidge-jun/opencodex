import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexCliUpdatePlan, resolveCodexCliUpdateArtifactTarget, spawnCodexCliUpdateMetadata, type CodexCliUpdateSpawn } from "../../src/codex/cli-update-plan";
import { startWindowsCliChild, type WindowsCliChildPolicy } from "../../src/codex/windows-cli-child";
import { npmNodeUnsupported, windowsNpmExecutionArgs } from "../../src/codex/windows-npm-execution";
import { createWindowsApplyFixtures, native, WINDOWS_APPLY_BUDGET_MS } from "../helpers/codex-cli-windows-apply-fixture";
import { createWindowsWholeUpdates } from "../helpers/codex-cli-windows-whole-update";

const { fixture, approved } = createWindowsApplyFixtures();
const { update, locked, installed } = createWindowsWholeUpdates(approved);
const node = Bun.which("node")!;
/** Makes the Node that is started with these arguments one without registerHooks, as before 22.15. */
function asOldNode(args: readonly string[]): string[] {
  const at = args.indexOf("--import");
  if (at < 0) throw new Error("no hook in this call");
  const module = 'import m,{syncBuiltinESMExports} from "node:module";delete m.registerHooks;syncBuiltinESMExports();';
  return [...args.slice(0, at), "--import", "data:text/javascript," + encodeURIComponent(module), ...args.slice(at)];
}
/** An npm that says so when it runs. */
function fakeNpm(body = 'console.log("npm ran");'): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-old-node-")), bin = join(root, "npm", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "npm-cli.js"), body);
  return join(bin, "npm-cli.js");
}
const resolveWith = (spawn: CodexCliUpdateSpawn, npmCli = fakeNpm()) =>
  resolveCodexCliUpdateArtifactTarget("latest", spawn, undefined, "win32", "x64", { node, npmCli });
const manual = ["npm", "install", "-g", "--registry=https://registry.npmjs.org", "@openai/codex@latest"];

test("a Node without the hook says so and never starts npm", () => {
  const run = spawnSync(node, asOldNode(windowsNpmExecutionArgs(fakeNpm(), [])), { encoding: "utf8" });
  expect(run.stdout).not.toContain("npm ran");
  expect(npmNodeUnsupported(run.status, run.stdout)).toEqual({ version: spawnSync(node, ["-v"], { encoding: "utf8" }).stdout.trim() });
});

test("an npm that ends with the same codes by itself is not taken for an old Node", () => {
  for (const code of [9, 78]) for (const end of ["process.exit(" + code + ")", "process.exitCode = " + code]) {
    const run = spawnSync(node, windowsNpmExecutionArgs(fakeNpm(end), []), { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(1);
    expect(npmNodeUnsupported(run.status, null)).toBeNull();
  }
});

test("only that answer counts, not another failure of npm", () => {
  expect(npmNodeUnsupported(9, "")).toEqual({ version: null }); // Node before 18.18: bad option --import
  expect(npmNodeUnsupported(78, "ocx-node-unsupported v22.14.0")).toEqual({ version: "v22.14.0" });
  expect(npmNodeUnsupported(78, "ocx-node-unsupported <b>")).toEqual({ version: null });
  for (const [status, stdout] of [[0, ""], [1, ""], [null, ""], [78, ""], [9, "{}"], [1, "ocx-node-unsupported v22.14.0"]] as const) {
    expect(npmNodeUnsupported(status, stdout)).toBeNull();
  }
  // The output of the installer is not kept.
  expect([78, 9, 0, 1, null].map(status => npmNodeUnsupported(status, null))).toEqual([{ version: null }, { version: null }, null, null, null]);
});

test("the version check names an old Node, and a registry failure stays one", async () => {
  const target = await resolveWith((bin, args, options) => spawnCodexCliUpdateMetadata(bin, asOldNode(args), options));
  expect(target).toMatchObject({ kind: "unresolved", node: { version: expect.stringMatching(/^v\d+\./) } });
  const failed = await resolveWith(() => ({ status: 1, stdout: "" }));
  expect(failed.kind).toBe("unresolved");
  expect(failed).not.toHaveProperty("node");
});

test("the path of that Node does not show the name of the user", async () => {
  const shown = async (path: string, home?: string) => {
    const target = await resolveCodexCliUpdateArtifactTarget("latest", () => ({ status: 78, stdout: "ocx-node-unsupported v22.14.0" }), { USERPROFILE: home },
      "win32", "x64", { node: path, npmCli: fakeNpm() });
    return target.kind === "unresolved" && target.node?.path;
  };
  expect(await shown("C:\\Users\\Jane\\node\\node.exe")).toBe("C:\\Users\\[USER]\\node\\node.exe");
  expect(await shown("d:\\profiles\\jane\\node\\node.exe", "D:\\Profiles\\Jane\\")).toBe("~\\node\\node.exe");
  expect(await shown("D:\\Profiles\\Janet\\node.exe", "D:\\Profiles\\Jane")).toBe("D:\\Profiles\\Janet\\node.exe");
  expect(await shown("C:\\Program Files\\nodejs\\node.exe", "C:\\")).toBe("C:\\Program Files\\nodejs\\node.exe");
});

for (const old of [true, false]) test(old ? "a plan with an old Node is refused as that, with the way to update by hand" : "a plan without a registry answer keeps its reason", async () => {
  const at = { version: "v22.14.0", path: String.raw`C:\Program Files\nodejs\node.exe` };
  const plan = await createCodexCliUpdatePlan({ platform: "linux",
    inspect: async () => ({ schemaVersion: 1, managed: true, reason: "managed_npm_global", provenance: "npm-global", packageVersion: "1.0.0",
      versionEvidence: { kind: "package-manifest" }, installContentDigest: "a".repeat(64), location: "codex", shim: { status: "none" } }) as never,
    resolveTarget: () => ({ kind: "unresolved", reason: "metadata", ...(old ? { node: at } : {}) }) });
  expect(plan).toMatchObject({ applicable: false, planId: null, refusal: old ? "node_unsupported" : "target_unresolved", command: old ? manual : null });
  expect(plan.node).toEqual(old ? at : undefined);
});

native("an old Node at the download or the install is named, and nothing is left behind", async () => {
  const f = await fixture();
  for (const [step, outcome] of [["pack", "refused"], ["installer", "not_applied"]] as const) {
    const { result, steps } = await update(f, { ...f.deps, fetchArtifact: step === "pack" ? undefined : f.deps.fetchArtifact,
      startWindowsChild: invocation => startWindowsCliChild(invocation.policy === step ? { ...invocation, args: asOldNode(invocation.args) } : invocation) });
    expect(result, JSON.stringify(result)).toMatchObject({ outcome, reason: "node_unsupported", installedVersion: "1.0.0", leaseRetained: false, cleanupErrors: [] });
    expect(steps).toEqual([step] satisfies WindowsCliChildPolicy[]);
    expect({ locked: locked(f), installed: installed(f) }).toEqual({ locked: false, installed: "1.0.0" });
  }
  expect((await update(f, f.deps)).result).toMatchObject({ outcome: "applied", installedVersion: "1.1.0" });
}, 3 * WINDOWS_APPLY_BUDGET_MS);
