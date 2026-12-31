/**
 * Fixtures for the npm prepare/activate split: package trees, an in-process npm, and a separate proxy
 * process that holds a real event stream open. Everything lives in a temporary directory and listens
 * on 127.0.0.1:0.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import type { NpmStep, NpmStepResult, PrepareNpmUpdateOptions, ProbeSpawn } from "../../src/update/npm-prepare.mjs";
import { renameWithRetry } from "../../src/update/transactional-install.mjs";
import { removeTreeWithRetry } from "./remove-tree";

export const PKG = "@bitkyc08/opencodex";
export const BUN_VERSION = "1.5.0";
const BUN_BYTES = 10 * 1024 * 1024 + 4096;

/** A package tree that passes verifyInstallTree. Its launcher and Bun really run on POSIX. */
export function writePackageTree(
  packageDir: string,
  version: string,
  manifest: Record<string, unknown> = {},
  bunManifest: Record<string, unknown> = {},
): void {
  const bun = join(packageDir, "node_modules", "bun");
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  mkdirSync(join(packageDir, "src", "update"), { recursive: true });
  mkdirSync(join(bun, "bin"), { recursive: true });
  mkdirSync(join(packageDir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({
    name: PKG, version, engines: { node: ">=18" }, dependencies: { bun: BUN_VERSION, zod: "1.0.0" }, ...manifest,
  }));
  writeFileSync(join(packageDir, "bin", "ocx.mjs"), [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));',
    'if (process.argv[2] === "--version") console.log("opencodex v" + manifest.version);',
    "// " + "x".repeat(1200),
    "",
  ].join("\n"));
  writeFileSync(join(bun, "package.json"), JSON.stringify({ name: "bun", version: BUN_VERSION, ...bunManifest }));
  writeFileSync(join(bun, "bin", "bun.exe"), "#!/bin/sh\necho " + BUN_VERSION + "\nexit 0\n");
  // Sparse: the size gate wants more than 10 MB, and the shell stops at "exit 0".
  truncateSync(join(bun, "bin", "bun.exe"), BUN_BYTES);
  chmodSync(join(bun, "bin", "bun.exe"), 0o755);
  writeFileSync(join(packageDir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod", version: "1.0.0" }));
}

export function versionOf(packageDir: string): string | undefined {
  try { return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version; } catch { return undefined; }
}

const tarballBytes = (version: string) => Buffer.from("tarball of " + version);
export const integrityOf = (bytes: Uint8Array) => "sha512-" + createHash("sha512").update(bytes).digest("base64");
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]!;
/** Prepared stage package location on the shallow fast path (`<stage>/node_modules/<pkg>`). */
export const stagedPackageIn = (stageRoot: string) => join(stageRoot, "node_modules", ...PKG.split("/"));
/** Global-layout package location (fallback path and transaction stage: `<stage>/lib/node_modules/<pkg>` on POSIX). */
export const transactionPackageIn = (stageRoot: string) => process.platform === "win32"
  ? join(stageRoot, "node_modules", ...PKG.split("/")) : join(stageRoot, "lib", "node_modules", ...PKG.split("/"));

type Override = (args: string[], step: NpmStep) => NpmStepResult | undefined | Promise<NpmStepResult | undefined>;

/** npm as the updater sees it. The published version can move between two calls. */
export class FakeNpm {
  published = "2.0.0";
  integrity: unknown = undefined;
  tarballUrl: string | undefined;
  registryManifest: Record<string, unknown> = {};
  installedIntegrity: string | undefined;
  installedLockVersion: string | undefined;
  installedLockExtra: Record<string, unknown> = {};
  bunLockExtra: Record<string, unknown> = {};
  writeHiddenLock = true;
  writeBunLock = true;
  tarballBytesOverride: ((version: string) => Uint8Array) | undefined;
  readonly calls: { step: NpmStep["name"]; args: string[]; cwd?: string }[] = [];
  /** Runs before the default behaviour of a step; a returned result replaces it. */
  before: Override = () => undefined;
  /** Runs after npm wrote its files. */
  after: (args: string[], step: NpmStep) => void = () => {};
  manifest: Record<string, unknown> = {};
  bunManifest: Record<string, unknown> = {};

  readonly run = async (args: string[], step: NpmStep): Promise<NpmStepResult> => {
    this.calls.push({ step: step.name, args, cwd: step.cwd });
    const replaced = await this.before(args, step);
    if (replaced) return replaced;
    if (step.name === "resolve") {
      const selector = args[1]!.slice(PKG.length + 1);
      const version = /^\d/.test(selector) ? selector : this.published;
      return { status: 0, stdout: JSON.stringify({
        version,
        "dist.integrity": this.integrity !== undefined ? this.integrity : integrityOf(tarballBytes(version)),
        "dist.tarball": this.tarballUrl ?? ("http://127.0.0.1/" + version + ".tgz"),
        dependencies: { bun: BUN_VERSION, zod: "1.0.0" },
        engines: { node: ">=18" },
        ...this.registryManifest,
      }) };
    }
    if (step.name === "fetch") {
      const version = args[1]!.slice(PKG.length + 1);
      const destination = flag(args, "--pack-destination");
      const bytes = this.tarballBytesOverride ? this.tarballBytesOverride(version) : tarballBytes(version);
      writeFileSync(join(destination, "bitkyc08-opencodex-" + version + ".tgz"), bytes);
      this.after(args, step);
      return { status: 0, processTreeExited: true };
    }
    if (step.name === "rebuild") {
      this.after(args, step);
      return { status: 0, processTreeExited: true };
    }
    const prefix = step.cwd ?? flag(args, "--prefix");
    if (args.includes("-g")) {
      const tgz = args.at(-1)!;
      const version = /-(\d+\.\d+\.\d+(?:-[^/\\]+)?)\.tgz$/.exec(basename(tgz))?.[1] ?? this.published;
      writePackageTree(transactionPackageIn(prefix), version, this.manifest, this.bunManifest);
      this.after(args, step);
      return { status: 0, processTreeExited: true };
    }
    const lock = JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version: string; resolved: string; integrity: string }>;
    };
    const pinned = lock.packages["node_modules/" + PKG]!;
    writePackageTree(stagedPackageIn(prefix), pinned.version, this.manifest, this.bunManifest);
    if (this.writeHiddenLock) {
      const packages: Record<string, unknown> = {
        ["node_modules/" + PKG]: {
          version: this.installedLockVersion ?? pinned.version,
          resolved: pinned.resolved,
          integrity: this.installedIntegrity ?? integrityOf(tarballBytes(pinned.version)),
          ...this.installedLockExtra,
        },
      };
      if (this.writeBunLock) {
        packages["node_modules/" + PKG + "/node_modules/bun"] = {
          version: BUN_VERSION,
          resolved: "http://127.0.0.1/bun-" + BUN_VERSION + ".tgz",
          ...this.bunLockExtra,
        };
      }
      writeFileSync(join(prefix, "node_modules", ".package-lock.json"), JSON.stringify({
        name: "ocx-stage",
        lockfileVersion: 3,
        requires: true,
        packages,
      }));
    }
    this.after(args, step);
    return { status: 0, processTreeExited: true };
  };

  count(step: NpmStep["name"]): number { return this.calls.filter(call => call.step === step).length; }
}

/** Answers the staged Bun and launcher checks without starting anything. */
export const answeringProbe: ProbeSpawn = (file, args) => {
  const launcher = args.find(arg => arg.endsWith("ocx.mjs"));
  const stdout = launcher ? "opencodex v" + versionOf(join(launcher, "..", "..")) + "\n" : BUN_VERSION + "\n";
  return { status: file ? 0 : 1, signal: null, stdout };
};

export interface UpdateFixture {
  root: string; scopeDir: string; packageDir: string; stateHome: string; npm: FakeNpm; log: string[];
  options(overrides?: Partial<PrepareNpmUpdateOptions>): PrepareNpmUpdateOptions;
  stages(): string[];
  cleanup(): void;
}

export function updateFixture(liveVersion = "1.0.0"): UpdateFixture {
  // As activationHome does it: a Windows runner's TEMP can contain an 8.3 short name.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-npm-prepare-")));
  const scopeDir = join(root, "node_modules", "@bitkyc08");
  const packageDir = join(scopeDir, "opencodex");
  const stateHome = join(root, "home");
  mkdirSync(stateHome, { recursive: true });
  writePackageTree(packageDir, liveVersion);
  const npm = new FakeNpm(), log: string[] = [];
  return {
    root, scopeDir, packageDir, stateHome, npm, log,
    options: (overrides = {}) => ({
      // The answering probe starts nothing, so this Node only has to have a version.
      packageDir, pkgName: PKG, request: { tag: "latest" }, stateHome, runNpm: npm.run, node: { path: "node", version: "22.0.0" }, log: line => { log.push(line); },
      ...overrides, deps: { probe: answeringProbe, ...overrides.deps },
    }),
    stages: () => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-staging-")),
    cleanup: () => removeTreeWithRetry(root),
  };
}

/**
 * The first PATH folder that holds Node itself and npm's own script. A version manager's shim is
 * passed over, because in a private HOME it would download a runtime.
 */
export function installedNode(): { node: string; npmCli: string } | null {
  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    try {
      const node = realpathSync(join(directory, "node")), npmCli = realpathSync(join(directory, "npm"));
      if (basename(node) === "node" && basename(npmCli) === "npm-cli.js") return { node, npmCli };
    } catch { /* not here */ }
  }
  if (process.env.CI && process.platform !== "win32") throw new Error("the npm preparation tests need Node and npm");
  return null;
}

/** Another process replaces the live package, as a manual "npm install -g" does. */
export function replaceLivePackage(packageDir: string, version: string): void {
  if (!existsSync(packageDir)) { writePackageTree(packageDir, version); return; }
  // Move the old tree aside while writing the replacement so the filesystem cannot recycle its
  // inodes within the same clock tick when replacing with the same version.
  const replaced = packageDir + ".replaced-" + randomBytes(4).toString("hex");
  renameWithRetry(undefined, packageDir, replaced);
  let writeError: unknown;
  try { writePackageTree(packageDir, version); }
  catch (error) { writeError = error; throw error; }
  finally {
    if (writeError !== undefined) {
      try { removeTreeWithRetry(replaced); } catch { /* preserve writePackageTree error */ }
    } else {
      removeTreeWithRetry(replaced);
    }
  }
}

const PROXY_SOURCE = String.raw`
const { createServer } = require("node:http");
const server = createServer((request, response) => {
  if (request.url === "/healthz") return response.end(JSON.stringify({ pid: process.pid }));
  response.writeHead(200, { "content-type": "text/event-stream" });
  let tick = 0;
  const timer = setInterval(() => response.write("data: " + process.pid + ":" + (tick += 1) + "\n\n"), 10);
  request.on("close", () => clearInterval(timer));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

/** A separate server process with one client stream that stays open. */
export class LiveProxy {
  private ticks: string[] = [];
  private ended = false;
  stops = 0;
  private constructor(private readonly child: ChildProcess, private readonly port: number, private readonly abort: AbortController) {}

  static async start(): Promise<LiveProxy> {
    const child = spawn(process.execPath, ["-e", PROXY_SOURCE], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    const port = await new Promise<number>((resolve, reject) => {
      child.once("exit", code => reject(new Error("proxy fixture exited " + code)));
      child.stdout!.once("data", chunk => resolve(Number(String(chunk).trim())));
    });
    const abort = new AbortController(), proxy = new LiveProxy(child, port, abort);
    const response = await fetch("http://127.0.0.1:" + port + "/stream", { signal: abort.signal });
    void (async () => {
      const decoder = new TextDecoder();
      try { for await (const chunk of response.body!) proxy.ticks.push(decoder.decode(chunk)); } catch { /* closed below */ }
      proxy.ended = true;
    })();
    await proxy.nextTick();
    return proxy;
  }

  get pid(): number { return this.child.pid!; }

  private async nextTick(): Promise<void> {
    const seen = this.ticks.length, deadline = Date.now() + 5_000;
    while (this.ticks.length === seen) {
      if (this.ended || Date.now() > deadline) throw new Error("the open stream stopped");
      await Bun.sleep(5);
    }
  }

  /** The same process answers, and the stream opened before the update still delivers. */
  async expectUndisturbed(): Promise<void> {
    if (this.stops !== 0) throw new Error("the proxy was asked to stop");
    await this.nextTick();
    const health = await (await fetch("http://127.0.0.1:" + this.port + "/healthz")).json() as { pid: number };
    if (health.pid !== this.pid) throw new Error("another process answers");
    if (!this.ticks.every(tick => tick.includes(this.pid + ":"))) throw new Error("the stream changed process");
  }

  /** What an updater's stop hook does: it ends the process. */
  readonly stop = async () => {
    this.stops += 1;
    const exited = new Promise(resolve => this.child.once("exit", resolve));
    this.child.kill("SIGKILL");
    await exited;
    return { ok: true, stopped: true };
  };

  async streamEnded(): Promise<boolean> {
    for (let i = 0; i < 400 && !this.ended; i += 1) await Bun.sleep(5);
    return this.ended;
  }

  close(): void { this.abort.abort(); this.child.kill("SIGKILL"); }
}
