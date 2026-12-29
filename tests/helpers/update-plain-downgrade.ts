import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { repoPath } from "./repo-root";
import { NPM_STUB_SOURCE } from "./npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "./update-runtime-tree";
import { emptyChildObservations, patchChildObservation } from "../../src/link/child-observations";
import { writeLinkStore, type LinkRecord } from "../../src/link/store";

const PKG = "@bitkyc08/opencodex";
const LINK = "lnk_0123456789abcdef";
const link: LinkRecord = { id: LINK, alias: "pen-child", direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz012345",
  tunnelPort: 41000, apiKeyId: "key-a", createdAt: "2026-11-01T00:00:00.000Z", remotePlatform: "posix", childKind: "full" };

// One fake for npm, pnpm and bun. The registry answers every version question with OCX_FIXTURE_TARGET, or fails when it is empty.
const FAKE_MANAGER = `#!@@NODE@@
${NPM_STUB_SOURCE}const fs = require("node:fs"), p = require("node:path"), a = process.argv.slice(2), e = process.env, name = p.basename(process.argv[1]);
fs.appendFileSync(e.OCX_FIXTURE_LOG, JSON.stringify([name, ...a]) + "\\n");
const manifest = p.join(e.OCX_FIXTURE_PKG, "package.json"), target = e.OCX_FIXTURE_TARGET || "2.100.40";
const write = file => {
  const m = JSON.parse(fs.readFileSync(file)); m.version = target; fs.writeFileSync(file, JSON.stringify(m));
  if (e.OCX_FIXTURE_V1) {
    const update = p.join(p.dirname(file), "src/update");
    fs.copyFileSync(e.OCX_FIXTURE_V1, p.join(update, "service-home-probe-entry.ts"));
    fs.unlinkSync(p.join(update, "bun-probe.toml"));
  }
};
if (name === "npm" && e.OCX_FIXTURE_TARGET && stubRegistry(a, target)) process.exit(0);
if (a[0] === "view") { if (!e.OCX_FIXTURE_TARGET) process.exit(1); console.log(a.includes("dist.integrity") ? "sha512-YWJj" : target); }
else if (name === "npm" && a[0] === "config") console.log(e.OCX_FIXTURE_CACHE);
else if (name === "npm" && a[0] === "install") {
  const stage = p.join(a[a.indexOf("--prefix") + 1], "lib/node_modules/${PKG}");
  fs.cpSync(e.OCX_FIXTURE_PKG, stage, { recursive: true, mode: fs.constants.COPYFILE_FICLONE }); write(p.join(stage, "package.json"));
}
else if (name === "pnpm" && a[0] === "list") console.log(JSON.stringify([{ path: e.OCX_FIXTURE_GROUP,
  dependencies: { "${PKG}": { version: JSON.parse(fs.readFileSync(manifest)).version, path: e.OCX_FIXTURE_PKG } } }]));
else if (name === "pnpm" && a[0] === "root") console.log(e.OCX_FIXTURE_GROUP + "/node_modules");
else if (name === "pnpm" && a[0] === "store") console.log(e.OCX_FIXTURE_STORE);
else if (name === "pnpm" && a[0] === "config") console.log({ "store-dir": e.OCX_FIXTURE_STORE, "global-dir": p.dirname(e.OCX_FIXTURE_GROUP), "global-bin-dir": e.OCX_FIXTURE_BIN }[a[2]] ?? "undefined");
else if (name !== "npm" && a[0] === "add") write(manifest);
else process.exit(90);
`;

type Installer = "npm" | "pnpm" | "bun";

export function install(installer: Installer, registered = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `ocx-plain-down-${installer}-`)));
  const group = join(root, "global/v11"), bin = join(root, "bin"), home = join(root, "home"), log = join(root, "manager.log");
  const modules = installer === "npm" ? join(root, "lib/node_modules") : installer === "pnpm" ? join(group, "node_modules") : join(root, ".bun/install/global/node_modules");
  const pkg = join(modules, PKG);
  for (const dir of [bin, join(root, "cache"), join(root, "store/v11"), pkg]) mkdirSync(dir, { recursive: true });
  copyUpdateRuntime(pkg);
  if (installer === "npm") copyRuntimeDependencies(pkg);
  else symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"));
  if (installer === "pnpm") writeFileSync(join(modules, ".modules.yaml"), "layoutVersion: 5\n");
  const executable = Bun.which("node"); if (!executable) throw new Error("Node required");
  const node = spawnSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
  for (const name of ["npm", "pnpm", "bun"]) { writeFileSync(join(bin, name), FAKE_MANAGER.replace("@@NODE@@", node)); chmodSync(join(bin, name), 0o755); }
  for (const name of ["ocx", "opencodex"]) { writeFileSync(join(bin, name), `#!/bin/sh\nexec '${node}' '${pkg}/bin/ocx.mjs' "$@"\n`); chmodSync(join(bin, name), 0o755); }
  const legacy = join(root, "v1.ts");
  if (registered) {
    // v2.100.38's direct Bun entry. It calls the real authority without a cwd dependency.
    writeFileSync(legacy, `import { inspectUpdateServiceHome } from "./service-home-authority";
      import { isUpdateHomeProbe } from "./service-home-policy.mjs";
      if (import.meta.main) {
        if (!isUpdateHomeProbe(process.argv.slice(2))) process.exit(1);
        console.log(JSON.stringify({ schemaVersion: 1, ...inspectUpdateServiceHome() }));
      }`);
    mkdirSync(join(root, "codex"));
    mkdirSync(join(root, "sqlite"));
    const unit = join(root, ".config/systemd/user/opencodex-proxy.service");
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, `[Service]\nEnvironment="CODEX_HOME=${join(root, "codex")}"\nEnvironment="OPENCODEX_HOME=${home}"\n`);
    writeFileSync(join(bin, "systemctl"), '#!/bin/sh\nprintf "LoadState=loaded\\nActiveState=active\\nFragmentPath=$HOME/.config/systemd/user/opencodex-proxy.service\\nNeedDaemonReload=no\\n"\n', { mode: 0o755 });
    // Exercise the production update transaction but keep every service action inside the fixture.
    const launcher = join(pkg, "bin/ocx.mjs");
    writeFileSync(launcher, readFileSync(launcher, "utf8").replace("const here =", `
      if (!["update", "--version"].includes(process.argv[2])) {
        const fs = await import("node:fs");
        fs.appendFileSync(process.env.OCX_FIXTURE_LOG, JSON.stringify(["ocx", ...process.argv.slice(2)]) + "\\n");
        if (process.argv[2] === "stop" && fs.existsSync(process.env.HOME + "/change-on-stop")) {
          fs.writeFileSync(process.env.CODEX_HOME + "/config.toml", 'sqlite_home = "sqlite"');
        }
        if (process.argv[2] === "status") console.log(JSON.stringify({startup:{serviceViable:true}}));
        process.exit(["stop", "service", "status"].includes(process.argv[2]) ? 0 : 1);
      }
      const here =`));
  }
  const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8"));
  const observations = join(home, "link/child-observations.json");
  return {
    root, home, pkg, legacy,
    remove: () => rmSync(root, { recursive: true, force: true }), observations,
    /** Runs plain "ocx update" on a fresh Home and says what the package manager did. */
    update(o: { from: string; target: string; args?: string[]; linked?: boolean; prepare?: () => void }) {
      rmSync(home, { recursive: true, force: true }); rmSync(log, { force: true });
      mkdirSync(dirname(observations), { recursive: true });
      writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ ...manifest, version: o.from }));
      if (o.linked !== false) writeLinkStore(join(home, "link/links.json"), { version: 1, listenerPort: 18181, links: [link] });
      if (registered) writeFileSync(join(home, "service-state.json"), JSON.stringify({
        version: 1, codexHome: join(root, "codex"), opencodexHome: home, codexSqliteHome: join(root, "sqlite"),
      }));
      o.prepare?.();
      const run = spawnSync(node, [join(pkg, "bin/ocx.mjs"), "update", ...(o.args ?? [])], { cwd: root, encoding: "utf8", timeout: 60_000, env: {
        HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: join(root, "codex"), OCX_TEST_HOME_GUARD: "1", OCX_NO_DESKTOP_HANDOFF: "1",
        OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OPENCODEX_BUN_PATH: process.execPath, PATH: bin,
        ...(registered ? { OCX_FIXTURE_V1: legacy } : {}), OCX_FIXTURE_LOG: log, OCX_FIXTURE_CACHE: join(root, "cache"), OCX_FIXTURE_PKG: pkg, OCX_FIXTURE_GROUP: group, OCX_FIXTURE_BIN: bin,
        OCX_FIXTURE_STORE: join(root, "store/v11"), OCX_FIXTURE_TARGET: o.target } });
      const calls = (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map(line => JSON.parse(line) as string[]);
      return { output: run.stdout + run.stderr, status: run.status, service: calls.filter(call => call[0] === "ocx"),
        installed: calls.some(call => call[1] === "install" || call[1] === "add"), version: JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version as string };
    },
  };
}

export const PREVIEW = "2.101.0-preview.20261220", OLDER = "2.100.40";

/** Use the same update matrix for each package manager, with independent CI process budgets. */
export function checkPlainDowngrade(installer: Installer): void {
  const box = install(installer);
  const damaged = () => writeFileSync(box.observations, "{broken");
  const observed = (installedVersion: string) => () => {
    const file = emptyChildObservations();
    patchChildObservation(file, LINK, { installedVersion, installKind: "npm" }, new Date());
    writeFileSync(box.observations, JSON.stringify(file));
  };
  const unsettled = () => { observed(OLDER)(); writeFileSync(`${box.observations}.unsettled-${LINK}`, ""); };
  const refused = (o: Parameters<typeof box.update>[0], says: string) => {
    const run = box.update(o);
    expect({ status: run.status, installed: run.installed, version: run.version }, run.output).toEqual({ status: 1, installed: false, version: o.from });
    expect(run.output).toContain(says);
  };
  const applied = (o: Parameters<typeof box.update>[0]) => {
    const run = box.update(o);
    expect({ installed: run.installed, version: run.version }, run.output).toEqual({ installed: true, version: o.target || OLDER });
    expect(run.output).not.toContain("this Home cannot go back");
  };
  try {
    const toLatest = { from: PREVIEW, target: OLDER, args: ["--tag", "latest"] };
    // Nothing to protect: no link, or a Child that said a moment ago that it is not newer.
    applied({ ...toLatest, linked: false });
    applied({ ...toLatest, linked: false, prepare: damaged });
    applied({ ...toLatest, prepare: observed(OLDER) });
    // An update never asks.
    applied({ from: OLDER, target: "2.101.0", prepare: damaged });
    applied({ from: PREVIEW, target: "2.101.0", args: ["--tag", "latest"], prepare: unsettled });
    // Up to npm's own limit of 256 characters.
    applied({ from: OLDER, target: `2.101.0-${"a".repeat(248)}`, prepare: damaged });
    // No answer from the registry does not stop a Home without links.
    for (const unanswered of [{ from: PREVIEW, target: "", args: ["--tag", "latest"], linked: false }, { from: "2.101.0", target: "", linked: false }]) {
      // npm needs the published checksum for the download that it checks before the proxy stops.
      if (installer === "npm") refused(unanswered, "the registry did not answer");
      else applied(unanswered);
    }
    refused({ ...toLatest, prepare: damaged }, "its record of linked Children was damaged");
    refused({ ...toLatest, prepare: unsettled }, "Check these Children with ocx link check");
    refused({ ...toLatest, prepare: observed(PREVIEW) }, `${LINK} (pen-child) runs ${PREVIEW}`);
    // The other channel can be older as well, and a tag that was moved back is older on its own channel.
    refused({ from: "2.101.0", target: PREVIEW, args: ["--tag", "preview"], prepare: damaged }, "was damaged");
    refused({ from: "2.101.0", target: OLDER, prepare: damaged }, "was damaged");
    refused({ from: PREVIEW, target: "", args: ["--tag", "latest"], prepare: observed(OLDER) }, "could not tell whether this update installs an older version");
    // The same channel too: its tag can have been moved back.
    refused({ from: "2.101.0", target: "", prepare: damaged }, "could not tell whether this update installs an older version");
    refused({ ...toLatest, prepare: () => writeFileSync(join(dirname(box.observations), "links.json"), "{broken") }, "could not be read");
  } finally { box.remove(); }
}

export function checkInterruptedRefresh(installer: Installer): void {
  const box = install(installer);
  const home = dirname(dirname(box.observations)), issuer = "https://auth.x.ai", grant = credentialGrant(issuer, "rt-a");
  const recordPath = join(home, "credential-wal", grant + ".json");
  const interrupted = (state: "dispatched" | "rotated" | "damaged") => () => {
    writeFileSync(join(home, "auth.json"), JSON.stringify({ xai: { activeAccountId: "a", accounts: [{ id: "a", credential: { access: "at-a", refresh: "rt-a", expires: 1 } }] } }));
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, state === "damaged" ? "{" : JSON.stringify({ v: 1, state, attempt: "1", engine: "ts", epoch: 0, issuer, baseGrant: grant, startedAt: 1,
      targets: [{ store: "auth", provider: "xai", account: "a", baseGen: "g" }], next: state === "rotated" ? { refresh: "rt-b", access: "at-b", expires: 9, partial: false } : null }));
  };
  const login = () => JSON.parse(readFileSync(join(home, "auth.json"), "utf8")).xai.accounts[0];
  const down = { from: PREVIEW, target: OLDER, args: ["--tag", "latest"], linked: false };
  try {
    let run = box.update({ ...down, prepare: interrupted("rotated") });
    expect({ installed: run.installed, version: run.version }, run.output).toEqual({ installed: true, version: OLDER });
    expect(login()).toMatchObject({ credential: { refresh: "rt-b", access: "at-b", expires: 9 } });
    expect(existsSync(recordPath)).toBe(false);
    run = box.update({ ...down, prepare: interrupted("dispatched") });
    expect({ installed: run.installed, version: run.version }, run.output).toEqual({ installed: true, version: OLDER });
    expect(login()).toMatchObject({ needsReauth: true, paused: true, credential: { refresh: "rt-a" } });
    expect(run.output).toContain("these logins were paused");
    // The older version is not put in place when a login cannot be protected. npm has downloaded it beside the installed one by then.
    run = box.update({ ...down, prepare: interrupted("damaged") });
    expect({ status: run.status, installed: run.installed, version: run.version }, run.output).toEqual({ status: 1, installed: installer === "npm", version: PREVIEW });
    expect(readdirSync(dirname(box.pkg)).filter(name => name.startsWith(".ocx-staging"))).toEqual([]);
    expect(run.output).toContain("recovery_required");
    expect(existsSync(recordPath)).toBe(true);
    // An update to a newer version keeps the records for it.
    run = box.update({ from: OLDER, target: "2.101.0", linked: false, prepare: interrupted("dispatched") });
    expect({ installed: run.installed, version: run.version }, run.output).toEqual({ installed: true, version: "2.101.0" });
    expect(login().paused).toBeUndefined();
  } finally { box.remove(); }
}
