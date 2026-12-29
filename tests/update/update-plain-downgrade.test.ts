import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { mayLowerVersion } from "../../src/update/plain-downgrade-guard.mjs";
import { probeUpdateServiceHome } from "../../src/update/service-home-probe.mjs";
import { install, OLDER, PREVIEW } from "../helpers/update-plain-downgrade";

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
