import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { NPM_STUB_SOURCE } from "../helpers/npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { emptyChildObservations, patchChildObservation } from "../../src/link/child-observations";
import { writeLinkStore, type LinkRecord } from "../../src/link/store";
import { mayLowerVersion } from "../../src/update/plain-downgrade-guard.mjs";
import { probeUpdateServiceHome } from "../../src/update/service-home-probe.mjs";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";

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
  const stage = p.join(stubPrefix(a), "node_modules/${PKG}");
  fs.cpSync(e.OCX_FIXTURE_PKG, stage, { recursive: true, mode: fs.constants.COPYFILE_FICLONE }); write(p.join(stage, "package.json")); stubCommitLock(a);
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

function install(installer: Installer, registered = false) {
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

const PREVIEW = "2.101.0-preview.20261220", OLDER = "2.100.40";

test.skipIf(process.platform === "win32").each(["npm", "pnpm", "bun"] as const)("a plain %s update does not go below linked Children it cannot account for", installer => {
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
}, 240_000);

test.skipIf(process.platform === "win32").each(["npm", "pnpm", "bun"] as const)("a plain %s update to an older version first finishes interrupted login refreshes", installer => {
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
}, 240_000);

test("only an older target, or one that cannot be compared, may lower the version", () => {
  const long = (core: string, length: number) => `${core}-${"a".repeat(length - core.length - 1)}`;
  for (const [current, target] of [[OLDER, "2.100.41"], [OLDER, OLDER], [PREVIEW, "2.101.0"], [PREVIEW, "2.101.0-preview.20261220.1"], ["2.100.9", "2.100.10-preview.20261220"],
    [OLDER, long("2.101.0", 97)], [OLDER, long("2.101.0", 129)], [OLDER, long("2.101.0", 256)]] as const) expect(mayLowerVersion(current, target), target).toBe(false);
  for (const [current, target] of [[PREVIEW, OLDER], ["2.101.0", PREVIEW], ["2.100.10", "2.100.9"], ["2.101.0", long("2.101.0", 256)],
    [OLDER, ""], [OLDER, null], [OLDER, "latest"], ["?", OLDER]] as const) expect(mayLowerVersion(current, target), String(target)).toBe(true);
});

test.skipIf(process.platform !== "linux").each(["npm", "pnpm"] as const)("%s downgrade to v2.100.38 verifies the registered home and refreshes the service", installer => {
  const box = install(installer, true);
  try {
    writeFileSync(join(box.root, "codex/config.toml"), "sqlite_home = " + JSON.stringify(join(box.root, "sqlite")));
    const result = box.update({ from: "3.0.0", target: "2.100.38", linked: false });
    expect(result.status, result.output).toBe(0);
    expect(result.version).toBe("2.100.38");
    expect(result.service).toEqual([["ocx", "stop", "--json"], ["ocx", "service", "repair"], ["ocx", "status", "--json"]]);
    // The refreshed service does not answer yet, so npm keeps the previous version until the proxy confirms.
    const journal = JSON.parse(readFileSync(join(box.home, "update/journal.json"), "utf8"));
    expect(journal.phase).toBe(installer === "npm" ? "probation" : "committed");
    if (installer === "npm") expect(existsSync(join(journal.from.root, "package.json"))).toBe(true);
  } finally { box.remove(); }
}, 90_000);

test.skipIf(process.platform !== "linux")("v1 downgrade through pnpm refuses relative SQLite paths before stopping or activating", () => {
  const box = install("pnpm", true);
  try {
    writeFileSync(join(box.root, "codex/config.toml"), '"sqlite_home" = "sqlite"');
    const result = box.update({ from: "3.0.0", target: "2.100.38", linked: false });
    expect(result.status, result.output).toBe(1);
    expect(result.service, result.output).toEqual([]);
    expect(result.installed).toBe(false);
    expect(result.version).toBe("3.0.0");
    expect(result.output).toContain("absolute");
  } finally { box.remove(); }
}, 90_000);

test.skipIf(process.platform !== "linux")("v1 downgrade through pnpm restores the original service if SQLite becomes relative during stop", () => {
  const box = install("pnpm", true);
  try {
    writeFileSync(join(box.root, "codex/config.toml"), "sqlite_home = " + JSON.stringify(join(box.root, "sqlite")));
    writeFileSync(join(box.root, "change-on-stop"), "");
    const result = box.update({ from: "3.0.0", target: "2.100.38", linked: false });
    expect(result.status, result.output).toBe(1);
    expect(result.installed).toBe(false);
    expect(result.version).toBe("3.0.0");
    expect(result.service).toEqual([["ocx", "stop", "--json"], ["ocx", "service", "repair"], ["ocx", "status", "--json"]]);
  } finally { box.remove(); }
}, 90_000);

test.skipIf(process.platform !== "linux")("legacy v1 service authority follows effective SQLite inputs and rejects cwd-dependent records", () => {
  const box = install("pnpm", true);
  try {
    const { root, home, pkg } = box;
    mkdirSync(home);
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(repoPath("package.json"), "utf8")), version: "2.100.38" }));
    const update = join(pkg, "src/update");
    const entry = join(update, "service-home-probe-entry.ts");
    writeFileSync(entry, readFileSync(box.legacy));
    rmSync(join(update, "bun-probe.toml"));
    writeFileSync(join(root, "bunfig.toml"), 'preload = ["./marker.js"]');
    writeFileSync(join(root, "marker.js"), 'require("node:fs").writeFileSync("preloaded", "yes")');
    const state = { version: 1, codexHome: join(root, "codex"), opencodexHome: home, codexSqliteHome: join(root, "sqlite") };
    const config = join(root, "codex/config.toml");
    const code = `import { probeUpdateServiceHome } from ${JSON.stringify(pathToFileURL(repoPath("src/update/service-home-probe.mjs")).href)};
      import { spawnSync } from "node:child_process";
      console.log(JSON.stringify(probeUpdateServiceHome(spawnSync, process.env.OPENCODEX_BUN_PATH,
        [${JSON.stringify(entry)}], { env: process.env })));`;
    const probe = (overrides: Partial<typeof state> = {}) => {
      writeFileSync(join(home, "service-state.json"), JSON.stringify({ ...state, ...overrides }));
      const result = spawnSync(Bun.which("node")!, ["--input-type=module", "-e", code], {
        cwd: root, timeout: 15_000, encoding: "utf8", env: { HOME: root, PATH: join(root, "bin"), OCX_TEST_HOME_GUARD: "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(),
          OPENCODEX_BUN_PATH: process.execPath, OPENCODEX_HOME: "home", CODEX_HOME: "codex", CODEX_SQLITE_HOME: "sqlite" },
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(probe()).toEqual({ kind: "same" });
    writeFileSync(config, '[settings]\nsqlite_home = "unused"');
    expect(probe()).toEqual({ kind: "same" });
    writeFileSync(config, 'sqlite_home = "~/sqlite"');
    expect(probe()).toEqual({ kind: "same" });
    expect(probe({ codexSqliteHome: home })).toMatchObject({ kind: "foreign", subject: expect.stringMatching(/^[a-f0-9]{64}$/) });
    writeFileSync(config, '"sqlite_home" = "sqlite"');
    expect(probe()).toEqual({ kind: "unknown" });
    // A legacy comparison can actually say "same" for the wrong directory.
    mkdirSync(join(update, "sqlite"));
    expect(probe({ codexSqliteHome: join(update, "sqlite") })).toEqual({ kind: "unknown" });
    expect(probe({ codexSqliteHome: undefined })).toEqual({ kind: "same" });
    expect(probe({ codexHome: home }).kind).toBe("foreign");
    writeFileSync(config, "");
    expect(probe({ codexHome: "codex" })).toEqual({ kind: "unknown" });
    expect(probe({ codexSqliteHome: "sqlite" })).toEqual({ kind: "unknown" });
    const units = join(root, ".config/systemd/user");
    writeFileSync(join(units, "opencodex-proxy.service"), '[Service]\nEnvironment="CODEX_HOME=codex"\n');
    expect(probe()).toEqual({ kind: "unknown" });
    expect(existsSync(join(root, "preloaded"))).toBe(false);
  } finally { box.remove(); }
}, 60_000);

test.skipIf(process.platform !== "linux").each([false, true])("legacy confirmation refuses SQLite becoming relative on the final read (ignores cwd=%s)", ignoresCwd => {
  const box = install("pnpm", true);
  try {
    const { root, home, pkg } = box;
    mkdirSync(home);
    writeFileSync(join(pkg, "package.json"), readFileSync(repoPath("package.json")));
    const update = join(pkg, "src/update");
    const entry = join(update, "service-home-probe-entry.ts");
    writeFileSync(entry, readFileSync(box.legacy));
    const sqlite = join(update, "sqlite");
    mkdirSync(sqlite);
    const codex = join(root, "codex");
    writeFileSync(join(home, "service-state.json"), JSON.stringify({
      version: 1, codexHome: codex, opencodexHome: home, codexSqliteHome: sqlite,
    }));
    const config = join(codex, "config.toml");
    writeFileSync(config, "sqlite_home = " + JSON.stringify(sqlite));
    // Each child gets a fresh module. Only the confirmation child reads the
    // setting twice. Both spellings point at the same directory from the probe.
    const paths = join(pkg, "src/codex/paths.ts");
    const source = readFileSync(paths, "utf8");
    writeFileSync(paths, `import { writeFileSync } from "node:fs"; let reads = 0;\n` + source.replace(
      "const configPath = join(codexHome, \"config.toml\");",
      '$&\n  if (++reads === 2) writeFileSync(configPath, \'sqlite_home = "sqlite"\');',
    ));
    if (ignoresCwd) {
      // v2.100.38 does not pass the cwd dependency to the SQLite resolver.
      const authority = join(update, "service-home-authority.ts");
      writeFileSync(authority, readFileSync(authority, "utf8").replace(", cwd: deps.cwd", ""));
    }
    const answer = probeUpdateServiceHome(spawnSync, process.execPath, [entry], { env: {
      HOME: root, PATH: join(root, "bin"), OCX_TEST_HOME_GUARD: "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(),
      OPENCODEX_HOME: home, CODEX_HOME: codex,
    } });
    expect(readFileSync(config, "utf8")).toBe('sqlite_home = "sqlite"');
    expect(answer.kind).toBe("unknown");
  } finally { box.remove(); }
}, 45_000);
