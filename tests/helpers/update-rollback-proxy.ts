/**
 * The published launcher's whole npm update, with a stub npm and a disposable home. The proxies are
 * real processes: only what npm would download and the host's service registration are replaced.
 */
import { afterEach, beforeEach, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createIsolatedTestEnvironment } from "../../scripts/test";
import { repoPath } from "./repo-root";
import { npmStubCases } from "./npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "./update-runtime-tree";

export const PKG = "@bitkyc08/opencodex";

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() => typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")));
  });
});

/** A runnable package tree of this checkout under another version. */
function writePackage(dir: string, version: string, homeKind: string): void {
  mkdirSync(dir, { recursive: true });
  copyUpdateRuntime(dir);
  copyRuntimeDependencies(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(repoPath("package.json"), "utf8")), version }));
  const patch = (file: string, from: string, to: string) => {
    const path = join(dir, file), source = readFileSync(path, "utf8");
    if (source.split(from).length !== 2) throw new Error(`fixture seam changed: ${file}: ${from}`);
    writeFileSync(path, source.replace(from, () => to));
  };
  // This host's real service registration must not decide the outcome.
  patch("bin/ocx.mjs", "function readNodeUpdateHome(launcherPath, requireLegacy = false) {", `function readNodeUpdateHome(launcherPath, requireLegacy = false) {\n  return { kind: ${homeKind} };`);
  patch("src/update/launcher-service-flow.mjs", "const UPDATE_RECOVERY_READY_MS = 30_000;", "const UPDATE_RECOVERY_READY_MS = 12_000;");
  patch("src/update/backup-confirmation.ts", "CONFIRMATION_INTERVAL_MS = 5_000", "CONFIRMATION_INTERVAL_MS = 500");
}

/** The check before the stop starts the new version with --version, so only a real start may fail. */
export const CRASH = 'if (process.argv.includes("--version")) { console.log("opencodex v2.0.0"); process.exit(0); } ';

export interface ProxyFixture {
  isolated: ReturnType<typeof createIsolatedTestEnvironment>;
  scopeDir: string;
  live: string;
  staged: string;
  port: number;
  node: string;
}

/** Register one complete disposable home and cleanup pair in the calling suite.
 * Keep the mutable state scoped to that suite, even in a process with several files. */
export function useRollbackProxy(provide: (current: ProxyFixture) => void) {
  let isolated: ReturnType<typeof createIsolatedTestEnvironment>;
  let scopeDir: string, live: string, staged: string, port: number, node: string;

  const hostControl = () => join(isolated.root, "host-control.log");
  const versionOf = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  const backups = () => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-backup-"));
  const health = async () => {
    try { return await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) })).json() as { version?: string }; }
    catch { return null; }
  };
  const until = async (condition: () => boolean | Promise<boolean>, ms = 30_000) => {
    for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(100)) if (await condition()) return true;
    return false;
  };
  const launch = (...args: string[]) => {
    const run = spawnSync(node, [join(live, "bin", "ocx.mjs"), ...args], {
      cwd: isolated.root, encoding: "utf8", timeout: 100_000,
      env: { ...isolated.env, PATH: `${join(isolated.root, "fake-bin")}:${isolated.env.PATH ?? ""}`, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath },
    });
    return { status: run.status, output: run.stdout + run.stderr };
  };

  beforeEach(async () => {
    isolated = createIsolatedTestEnvironment();
    const { root } = isolated, home = isolated.env.OPENCODEX_HOME!;
    scopeDir = join(root, "lib", "node_modules", "@bitkyc08");
    live = join(scopeDir, "opencodex");
    staged = join(root, "registry");
    port = await freePort();
    node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, "fake-bin"));
    mkdirSync(join(root, "cache"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ port }));
    // A stopped proxy's record: the updater then owns bringing the runtime back.
    writeFileSync(join(home, "runtime-port.json"), JSON.stringify({ port, pid: 999_999_999 }));
    writeFileSync(join(root, "fake-bin", "npm"), `#!/bin/sh
case "$1" in
${npmStubCases("2.0.0")}
  config) echo '${join(root, "cache")}' ;;
  install) mkdir -p "$4/lib/node_modules/@bitkyc08" && cp -R '${staged}' "$4/lib/node_modules/${PKG}" ;;
  *) exit 1 ;;
esac
`);
    chmodSync(join(root, "fake-bin", "npm"), 0o755);
    // The host's service manager addresses the developer's own proxy by name, whatever HOME says.
    for (const name of ["systemctl", "launchctl", "sudo"]) {
      writeFileSync(join(root, "fake-bin", name), "#!/bin/sh\necho \"" + name + " $*\" >> '" + hostControl() + "'\nexit 1\n", { mode: 0o755 });
    }
    provide({ isolated, scopeDir, live, staged, port, node });
  });

  afterEach(async () => {
    launch("stop");
    await until(async () => await health() === null, 10_000);
    const asked = existsSync(hostControl()) ? readFileSync(hostControl(), "utf8").split("\n") : [];
    isolated.cleanup();
    expect(asked.filter(line => /^sudo|\b(start|stop|restart|kill|kickstart|bootstrap|bootout|enable|disable|daemon-reload)\b/.test(line))).toEqual([]);
  });

  const snapshots = () => {
    const dir = join(isolated.env.OPENCODEX_HOME!, "backups");
    return existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith("update-")) : [];
  };

  const journalPhase = () => JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "update", "journal.json"), "utf8")).phase;
  const kept = () => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-failed-") || name.startsWith(".ocx-lkg-"));

  const serve = async (version: string) => {
    launch("ensure");
    expect(await until(async () => (await health())?.version === version)).toBe(true);
    return JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid as number;
  };
  const stopsIn = (output: string) => output.split("Stopping the running proxy before updating").length - 1;
  return { writePackage, versionOf, backups, health, until, launch, snapshots, journalPhase, kept, serve, stopsIn };
}
