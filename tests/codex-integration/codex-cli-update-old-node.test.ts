import { expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { handleCodexCliUpdateCommand } from "../../src/cli/codex-cli-update";
import { createCodexCliUpdatePlan, withoutCommandWhileUpdateIsOpen, resolveCodexCliUpdateArtifactTarget, spawnCodexCliUpdateMetadata, type CodexCliUpdateSpawn } from "../../src/codex/cli-update-plan";
import * as provenance from "../../src/codex/cli-windows-plan-provenance";
import { startWindowsCliChild } from "../../src/codex/windows-cli-child";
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
const manual = [
  "npm", "install", "-g", "--registry=https://registry.npmjs.org",
  "--@openai:registry=https://registry.npmjs.org", "@openai/codex@latest",
];

test("a Node without the hook says so and never starts npm", () => {
  const run = spawnSync(node, asOldNode(windowsNpmExecutionArgs(fakeNpm(), [])), { encoding: "utf8" });
  expect(run.stdout).not.toContain("npm ran");
  expect(npmNodeUnsupported(run.status, run.stdout)).toEqual({ version: spawnSync(node, ["-v"], { encoding: "utf8" }).stdout.trim() });
});

test("only that answer counts, not another failure of npm", () => {
  expect(npmNodeUnsupported(78, "ocx-node-unsupported v22.14.0")).toEqual({ version: "v22.14.0" });
  expect(npmNodeUnsupported(78, "ocx-node-unsupported <b>")).toEqual({ version: null });
  for (const [status, stdout] of [[0, ""], [1, ""], [9, ""], [null, ""], [78, ""], [78, "{}"], [1, "ocx-node-unsupported v22.14.0"]] as const) {
    expect(npmNodeUnsupported(status, stdout)).toBeNull();
  }
});

test("exit code 9 means an old Node only when that Node says so", async () => {
  for (const [answer, version] of [["v18.17.1\n", "v18.17.1"], ["v16.20.2", "v16.20.2"], ["v18.18.0", null], ["v22.24.0", null], ["", null]] as const) {
    const calls: (readonly string[])[] = [];
    const target = await resolveWith((_bin, args) => { calls.push(args); return args[0] === "--version" ? { status: 0, stdout: answer } : { status: 9, stdout: "" }; });
    expect(calls).toHaveLength(2);
    expect(target.kind === "unresolved" && target.node?.version).toBe(version ?? undefined);
  }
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
    const target = await resolveCodexCliUpdateArtifactTarget("latest", () => ({ status: 78, stdout: "ocx-node-unsupported v22.14.0" }), { HOME: home },
      "win32", "x64", { node: path, npmCli: fakeNpm() });
    return target.kind === "unresolved" && target.node?.path;
  };
  expect(await shown("C:\\Users\\Jane\\node\\node.exe")).toBe("C:\\Users\\[USER]\\node\\node.exe");
  expect(await shown("d:\\profiles\\jane\\node\\node.exe", "D:\\Profiles\\Jane\\")).toBe("~\\node\\node.exe");
  expect(await shown("D:\\Profiles\\Janet\\node.exe", "D:\\Profiles\\Jane")).toBe("D:\\Profiles\\Janet\\node.exe");
  expect(await shown("C:\\Program Files\\nodejs\\node.exe", "C:\\")).toBe("C:\\Program Files\\nodejs\\node.exe");
  expect(await shown("\\\\?\\D:\\Profiles\\Jane\\node.exe", "D:\\Profiles\\Jane")).toBe("~\\node.exe");
  // A short name that Windows can no longer resolve is left out, because it still starts with the name.
  expect(await shown("D:\\Profiles\\JANE~1\\node.exe", "D:\\Profiles\\Jane")).toBe("D:\\Profiles\\[SHORT]\\node.exe");
});

const at = { version: "v22.14.0", path: "C:\\Program Files\\nodejs\\node.exe" };
for (const [name, target, refusal, command, help] of [
  ["an old Node", { node: at }, "node_unsupported", manual, "make sure that no update is running, close Codex"],
  ["no answer of the registry", {}, "target_unresolved", manual, "make sure that no update is running, close Codex"],
  ["an entry without a valid checksum", { unverified: true }, "target_unverified", null, "Do not install it by hand"],
] as const) test("a plan with " + name + " says so, with the way to update by hand only where that is safe", async () => {
  const planDeps = { platform: "linux" as const,
    inspect: async () => ({ schemaVersion: 1, managed: true, reason: "managed_npm_global", provenance: "npm-global", packageVersion: "1.0.0",
      versionEvidence: { kind: "package-manifest" }, installContentDigest: "a".repeat(64), location: "codex", shim: { status: "none" } }) as never,
    resolveTarget: () => ({ kind: "unresolved" as const, reason: "metadata", ...target }) };
  const plan = await createCodexCliUpdatePlan(planDeps);
  expect(plan).toMatchObject({ applicable: false, planId: null, refusal, command });
  expect(plan.node).toEqual("node" in target ? at : undefined);
  const print = async (shown: typeof plan) => {
    const lines: string[] = [], log = spyOn(console, "log").mockImplementation((...args) => { lines.push(args.join(" ")); });
    try { await handleCodexCliUpdateCommand(["plan"], { createPlan: async () => shown }); } finally { log.mockRestore(); }
    return lines.join("\n");
  };
  const text = await print(plan);
  expect(text).toContain(help);
  expect(text.includes("npm install -g")).toBe(command !== null);
  if (command) expect(text.split("\n")).toContain(`command: ${command.join(" ")}`);
  expect(text).not.toMatch(/indicative|ocx doctor/);
  // An earlier update may still be open: nothing leads around it.
  const open = await print(withoutCommandWhileUpdateIsOpen(plan, true));
  expect(open).toContain("Run 'ocx doctor'");
  expect(open).not.toMatch(/npm install|command below/);
});

test("a plan for a Node that is not started has no command, because it would start the same Node", async () => {
  const mocks = [spyOn(provenance, "windowsCodexCliPlanEvidence").mockReturnValue({ node: at.path } as never),
    spyOn(provenance, "withWindowsCodexCliPlanToolchain").mockImplementation(async (_report, _run, refused) => { refused?.("C:\\Program Files\\nodejs"); return null; })];
  let plan: Awaited<ReturnType<typeof createCodexCliUpdatePlan>>;
  try {
    plan = await createCodexCliUpdatePlan({ platform: "win32", resolveTarget: () => { throw new Error("must not start"); },
      inspect: async () => ({ schemaVersion: 1, managed: true, reason: "managed_npm_global", provenance: "npm-global", packageVersion: "1.0.0",
        versionEvidence: { kind: "package-manifest" }, installContentDigest: "a".repeat(64), location: "codex", shim: { status: "none" } }) as never });
  } finally { for (const mock of mocks) mock.mockRestore(); }
  expect(plan).toMatchObject({ applicable: false, planId: null, refusal: "node_not_trusted", command: null,
    node: { version: null, path: at.path, refusedPath: "C:\\Program Files\\nodejs" } });
  const lines: string[] = [], log = spyOn(console, "log").mockImplementation((...args) => { lines.push(args.join(" ")); });
  try { await handleCodexCliUpdateCommand(["plan"], { createPlan: async () => plan }); } finally { log.mockRestore(); }
  for (const text of ["not-accepted: C:\\Program Files\\nodejs", "Codex was not updated", "only you and administrators can change"]) expect(lines.join("\n")).toContain(text);
  expect(lines.join("\n")).not.toMatch(/npm install|command/);
});

native("a Node that others may change or that a link leads to is not started, and the plan names it", async () => {
  for (const [what, change] of [
    ["permissions", (folder: string) => Bun.spawnSync(["icacls", folder, "/grant", "*S-1-1-0:(OI)(CI)M"])],
    ["a second name", (folder: string) => linkSync(join(folder, "node_modules", "npm", "package.json"), join(folder, "second-name.json"))],
    ["a link further up", (folder: string) => symlinkSync(folder, join(dirname(folder), "node_modules"), "junction")],
  ] as const) {
    const f = await fixture(), folder = f.deps.inspectionDeps.env.PATH;
    let started = 0;
    const plan = () => createCodexCliUpdatePlan({ inspectionDeps: f.deps.inspectionDeps, spawnProcess: async () => { started++; return { status: 1, stdout: "" }; } });
    expect(await plan(), what).toMatchObject({ refusal: "target_unresolved", command: manual });
    expect(started).toBe(1);
    change(folder);
    const refused = await plan();
    expect(refused, what).toMatchObject({ applicable: false, refusal: "node_not_trusted", command: null, node: { version: null } });
    expect(refused.node!.path.toLowerCase().endsWith("node.exe")).toBe(true);
    expect(refused.node!.refusedPath, what).toEndWith({ permissions: basename(folder), "a second name": "package.json",
      "a link further up": [basename(dirname(folder)), "node_modules"].join("\\") }[what]);
    expect(started).toBe(1);
  }
}, 3 * WINDOWS_APPLY_BUDGET_MS);

native("an old Node at the download is named, and nothing is left behind", async () => {
  const f = await fixture();
  const { result, steps } = await update(f, { ...f.deps, fetchArtifact: undefined,
    startWindowsChild: invocation => startWindowsCliChild({ ...invocation, args: asOldNode(invocation.args) }) });
  expect(result, JSON.stringify(result)).toMatchObject({ outcome: "refused", reason: "node_unsupported", installedVersion: "1.0.0", leaseRetained: false, cleanupErrors: [] });
  expect(steps).toEqual(["pack"]);
  expect({ locked: locked(f), installed: installed(f) }).toEqual({ locked: false, installed: "1.0.0" });
  expect((await update(f, f.deps)).result).toMatchObject({ outcome: "applied", installedVersion: "1.1.0" });
}, 2 * WINDOWS_APPLY_BUDGET_MS);

/** Node as it was installed on the runner, not a copy: the folder and its permissions are what a user has. */
const installedNodes = process.env.CI && process.platform === "win32"
  ? [...new Set([node, "C:\\Program Files\\nodejs\\node.exe"].filter(existsSync).map(path => realpathSync.native(path)))] : [];
native("the check starts the installed Node in its own folder", async () => {
  if (!process.env.CI) return; // A computer of a developer may have other permissions.
  expect(installedNodes.length).toBeGreaterThan(0);
  const f = await fixture(), started: Record<string, string[]> = {};
  for (const path of installedNodes) {
    started[path] = [];
    await createCodexCliUpdatePlan({ inspectionDeps: { ...f.deps.inspectionDeps, env: { ...f.deps.inspectionDeps.env, PATH: dirname(path) } },
      spawnProcess: async bin => { started[path]!.push(bin); return { status: 1, stdout: "" }; } });
  }
  expect(started).toEqual(Object.fromEntries(installedNodes.map(path => [path, [path]])));
}, WINDOWS_APPLY_BUDGET_MS);
