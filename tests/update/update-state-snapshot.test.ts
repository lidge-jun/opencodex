import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";
import { trustedWindowsSystemDirectory } from "../../src/service/desktop-supervision.mjs";
import { icaclsNamesPath } from "../../src/lib/icacls-output.mjs";
import { codexFastPathReason } from "../../src/cli/codex-launcher";
import { commandNames } from "../../src/cli/registry";
import { parseCliHead } from "../../src/cli/root";
import { createStateSnapshot, markStateSnapshotSwapped, readSnapshotManifest } from "../../src/update/state-snapshot.mjs";
import { restoreState } from "../../src/update/state-restore.mjs";
import {
  createNpmStateSnapshotIfAllowed, interruptedRestoreRefusal, interruptedSnapshot, settleActivationSnapshot, startAuthorizer,
} from "../../src/update/npm-state-snapshot.mjs";
import { RESTORABLE_STATE_STORES } from "../../src/update/state-snapshot-registry.mjs";
import { repoPath } from "../helpers/repo-root";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../../src/update/pre-contract-stores.mjs";

let root: string;
let home: string;
let codexHome: string;
let userHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-state-snapshot-"));
  home = join(root, "ocx"); codexHome = join(root, "codex"); userHome = join(root, "user");
  for (const dir of [home, codexHome, userHome]) mkdirSync(dir, { recursive: true, mode: 0o700 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const roots = () => ({ "codex-home": codexHome, "user-home": userHome });
const write = (path: string, value: unknown, mode = 0o600) => {
  if (path.endsWith("config.json") && value && typeof value === "object" && !Array.isArray(value)
    && !Object.hasOwn(value, "defaultProvider") && value.providers && typeof value.providers === "object" && Object.hasOwn(value.providers, "mine")) {
    value = { ...value, defaultProvider: "mine" };
  }
  mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, JSON.stringify(value) + "\n", { mode });
};
const contract = { version: "2.100.0", buildSha: "a".repeat(40), reads: { ...PRE_CONTRACT_READS, config: [1, 2], "client-link-state": [1, 1], "link-child-state": [1, 1] } };
const manifestWith = (overrides: Record<string, unknown> = {}) => {
  const stores = Object.fromEntries(Object.entries(PRE_CONTRACT_HOME).map(([id, row]) => [id, {
    format: row.format, minReader: row.format, kind: row.kind === "derived" ? "derived" : "credential", rollback: row.kind === "derived" ? "rebuild" : "never",
  }]));
  stores.config = { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" };
  for (const store of RESTORABLE_STATE_STORES) stores[store.id] = { format: 1, minReader: 1, kind: "authoritative", rollback: "restore" };
  Object.assign(stores, overrides);
  return { schema: 1, homeId: "home-id-1", writtenBy: { version: "3.0.0", engine: "ts" }, stores };
};

function seed() {
  write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, apiKeys: [{ id: "old", key: "old" }], pausedCodexAccountIds: ["old"], userPreference: "before" });
  write(join(home, "state-manifest.json"), manifestWith());
  write(join(home, "link/client-link.json"), { linkId: "lnk_0123456789abcdef", alias: "child", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
  const childKey = "child-link-key";
  mkdirSync(join(home, "child"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "child/link-key"), childKey + "\n", { mode: 0o600 });
  write(join(home, "child/state.json"), { linkId: "lnk_0123456789abcdef", tokenFingerprint: createHash("sha256").update(childKey).digest("hex") });
  write(join(home, "auth.json"), { accessToken: "newer" });
  write(join(home, "codex-accounts.json"), { account: "newer" });
  write(join(home, "spend-ledger.jsonl"), { spent: 1 });
  write(join(home, "reset-credit-auto-redeem.json"), { used: 1 });
}

describe("U-06 Node state snapshots", () => {
  test("runs through plain Node without importing Bun or TypeScript", () => {
    const script = `import { createStateSnapshot } from ${JSON.stringify(new URL("../../src/update/state-snapshot.mjs", import.meta.url).href)}; console.log(typeof createStateSnapshot)`;
    const result = spawnSync(process.platform === "win32" ? "node.exe" : "node", ["--input-type=module", "-e", `${script}; console.log(Boolean(process.versions.bun))`], { env: { ...process.env }, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("function\nfalse");
  });

  test("copies only config, manifest, and registered restore rows with hashes and modes", () => {
    seed();
    const result = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0001" });
    const manifest = readSnapshotManifest(result.path) as any;
    expect(result.relativePath).toBe("backups/update-attempt-0001");
    expect(manifest.entries.map((entry: any) => entry.source)).toContain("config.json");
    expect(manifest.entries.map((entry: any) => entry.source)).toContain("state-manifest.json");
    expect(manifest.entries.map((entry: any) => entry.source)).toContain("link/client-link.json");
    expect(manifest.entries.map((entry: any) => entry.source)).not.toContain("auth.json");
    expect(manifest.entries.map((entry: any) => entry.source)).not.toContain("codex-accounts.json");
    expect(manifest.entries.map((entry: any) => entry.source)).not.toContain("spend-ledger.jsonl");
    expect(manifest.entries.filter((entry: any) => entry.present !== false).every((entry: any) => entry.size > 0 && /^[a-f0-9]{64}$/.test(entry.sha256))).toBe(true);
    // Windows has no permission bits; the copy there is protected by its ACL.
    if (process.platform !== "win32") expect(statSync(join(result.path, "files/opencodex-home/config.json")).mode & 0o777).toBe(0o600);
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0001" })).toThrow();
  });

  const commit = ({ attemptId }: { attemptId: string }) => settleActivationSnapshot({ home, attempt: attemptId, outcome: "committed" });

  test("retires cold successful snapshots and bounds the retained attempts", () => {
    seed();
    for (let index = 0; index < 4; index += 1) {
      const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: `cold-${String(index).padStart(4, "0")}` });
      commit(snapshot);
    }
    expect(readdirSync(join(home, "backups"))).toEqual(["update-cold-0003"]);
  });

  const take = (attemptId: string, swapped = true) => {
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId });
    if (swapped) markStateSnapshotSwapped(snapshot);
    return snapshot;
  };
  const kept = () => readdirSync(join(home, "backups")).sort();

  const activate = (attemptId: string) => createNpmStateSnapshotIfAllowed({
    home, roots: roots(), packageDir: root, attemptId,
    homePolicy: { packageOnly: false, initial: { kind: "absent" }, authorizeMutation: (kind: string) => kind === "package" },
  })!;

  test("journal snapshots survive legacy retirement and creation until a terminal outcome", () => {
    const attempt = "dbdf2366-37f3-41b6-89ef-66672822c102";
    const pending = activate(attempt);
    expect(pending.relativePath).toBe(`backups/update-${attempt}`);
    expect(readSnapshotManifest(pending.path).attemptId).toBe(attempt);
    commit(take("legacy-0001"));
    expect(existsSync(pending.path)).toBe(true);
    settleActivationSnapshot({ home, attempt, outcome: "cancelled" });
    commit(take("legacy-0002"));
    expect(kept()).toEqual(["update-legacy-0002"]);
  });

  test("a cancelled attempt whose swap may have begun keeps its snapshot until the next update takes one", () => {
    settleActivationSnapshot({ home, attempt: take("cancel-0001").attemptId, outcome: "cancelled" });
    expect(kept()).toEqual(["update-cancel-0001"]);
    take("commit-0001");
    expect(kept()).toEqual(["update-commit-0001"]);
  });

  test("only a newer rollback or commit supersedes a rolled back snapshot, even with reversed clocks", () => {
    const first = take("rollback-0001");
    settleActivationSnapshot({ home, attempt: first.attemptId, outcome: "rolled_back" });
    utimesSync(first.path, new Date(4e12), new Date(4e12));
    const cancelled = take("cancel-0001", false);
    settleActivationSnapshot({ home, attempt: cancelled.attemptId, outcome: "cancelled" });
    const second = take("rollback-0002");
    expect(existsSync(first.path)).toBe(true);
    settleActivationSnapshot({ home, attempt: second.attemptId, outcome: "rolled_back" });
    expect(existsSync(first.path)).toBe(false);
    const committed = take("commit-0001");
    expect(existsSync(second.path)).toBe(true);
    settleActivationSnapshot({ home, attempt: committed.attemptId, outcome: "committed" });
    expect(kept()).toEqual(["update-commit-0001"]);
  });

  test("recovery required before or after swap survives later rollbacks and commits", () => {
    for (const [id, swapped] of [["recover-0001", false], ["recover-0002", true]] as const) {
      const snapshot = take(id, swapped);
      settleActivationSnapshot({ home, attempt: id, outcome: "recovery_required" });
      expect(() => settleActivationSnapshot({ home, attempt: id, outcome: "committed" })).toThrow();
    }
    for (const outcome of ["rolled_back", "committed"] as const) {
      const snapshot = take(outcome);
      settleActivationSnapshot({ home, attempt: snapshot.attemptId, outcome });
    }
    expect(kept()).toEqual(["update-committed", "update-recover-0001", "update-recover-0002"]);
  });

  test("recovery required during snapshot creation protects the unfinished attempt", () => {
    const attempt = "recover-early";
    const dir = join(home, "backups", "update-" + attempt);
    write(join(dir, "update-snapshot-fence.json"), { schema: 1, attemptId: attempt, state: "incomplete" });
    settleActivationSnapshot({ home, attempt, outcome: "recovery_required" });
    commit(take("later-0001"));
    expect(existsSync(dir)).toBe(true);
  });

  test("an invalid successor cannot retire the previous rollback", () => {
    const first = take("rollback-0001");
    settleActivationSnapshot({ home, attempt: first.attemptId, outcome: "rolled_back" });
    const broken = take("rollback-0002");
    rmSync(broken.manifestPath);
    expect(() => settleActivationSnapshot({ home, attempt: broken.attemptId, outcome: "rolled_back" })).toThrow();
    expect(readSnapshotManifest(first.path).attemptId).toBe(first.attemptId);
  });

  test("a failed restore keeps its snapshot through later updates", () => {
    seed();
    const snapshot = take("needed-0002");
    writeFileSync(join(home, "child/link-key"), "rotated-child-key\n", { mode: 0o600 });
    expect(() => restoreState({ snapshotDir: snapshot.path, home, roots: roots() })).toThrow(/does not match/);
    for (const id of ["later-0001", "later-0002"]) commit(take(id));
    expect(kept()).toEqual(["update-later-0002", "update-needed-0002"]);
  });

  test.each([["the manifest", 1], ["the completion fence", 2]])("an updater killed before it writes %s leaves nothing behind after the next update", (_name, call) => {
    seed();
    const source = JSON.stringify(new URL("../../src/update/state-snapshot.mjs", import.meta.url).href);
    // Every copy is written by the time the clock is read for the first time.
    const script = `import { createStateSnapshot } from ${source}; let calls = 0;
      createStateSnapshot({ home: ${JSON.stringify(home)}, attemptId: "killed-0001", now: () => { if (++calls === ${call}) process.kill(process.pid, "SIGKILL"); return ""; } });`;
    const run = spawnSync("node", ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true });
    expect(run.status, run.stderr).not.toBe(0);
    const killed = join(home, "backups/update-killed-0001");
    expect(existsSync(join(killed, "files/opencodex-home/config.json"))).toBe(true);
    expect(() => readSnapshotManifest(killed)).toThrow();
    commit(take("whole-0001"));
    expect(kept()).toEqual(["update-whole-0001"]);
  });

  test("snapshots whose updater died before the new package went live do not pile up", () => {
    seed();
    for (const id of ["unswapped-0001", "unswapped-0002", "unswapped-0003"]) expect(readSnapshotManifest(take(id, false).path).attemptId).toBe(id);
    expect(kept()).toEqual(["update-unswapped-0003"]);
    take("swapped-0001");
    commit(take("whole-0001"));
    expect(kept()).toEqual(["update-swapped-0001", "update-whole-0001"]);
  });

  test("an attempt directory left empty by a killed updater goes, and one that holds anything stays", () => {
    seed();
    const backups = join(home, "backups");
    for (const name of ["update-empty-0001", "update-filled-0001"]) mkdirSync(join(backups, name), { recursive: true });
    writeFileSync(join(backups, "update-filled-0001/config.json"), "{}");
    // Cleanup without the lease must not take the directory of an updater that has just made it.
    const first = take("first-0001");
    mkdirSync(join(backups, "update-empty-0002"));
    commit(first);
    expect(kept()).toEqual(["update-empty-0002", "update-filled-0001", "update-first-0001"]);
    take("second-0001");
    expect(kept()).toEqual(["update-filled-0001", "update-first-0001", "update-second-0001"]);
  });

  test.each([1, 2, 3, 4, 5, 6])("a removal that is killed at step %i blocks no start and is finished by the next update", step => {
    seed();
    const snapshot = take("rejected-0001"), source = JSON.stringify(new URL("../../src/update/state-snapshot.mjs", import.meta.url).href);
    settleActivationSnapshot({ home, attempt: "rejected-0001", outcome: "rolled_back" });
    writeFileSync(join(snapshot.path, "update-snapshot-receipt.json"), JSON.stringify({ schema: 1, attemptId: "rejected-0001", state: "complete" }));
    take("next-0001");
    // Counts only the changes to the attempt that goes.
    const preload = join(root, "kill-removal.cjs");
    writeFileSync(preload, `const fs = require("node:fs"); let calls = 0;
      for (const name of ["rmSync", "renameSync"]) { const real = fs[name]; fs[name] = (...args) => { real(...args); if (String(args[0]).includes("update-rejected-0001") && ++calls === ${step}) process.kill(process.pid, "SIGKILL"); }; }
      require("node:module").syncBuiltinESMExports();`);
    const run = spawnSync("node", ["--require", preload, "--input-type=module", "-e", `import { settleActivationSnapshot } from ${source}; settleActivationSnapshot({ home: ${JSON.stringify(home)}, attempt: "next-0001", outcome: "committed" });`], { encoding: "utf8", windowsHide: true });
    expect(run.status, run.stderr).not.toBe(0);
    expect(run.stderr).toBe("");
    expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
    expect(interruptedSnapshot(home)).toBeNull();
    commit(take("last-0001"));
    expect(kept()).toEqual(["update-last-0001"]);
  });

  describe("starting while a state restore is unfinished", () => {
    const STARTS = [
      ["start"], ["start", "--port", "1"], ["restart"], ["ensure"], ["gui"], ["sync"], ["disconnect"], ["opencode"], ["mcode"], ["mmx"], ["__tray-start"], ["__tray-restart"], ["__gui-update-worker", "job", "latest", "restart"],
      ["update"], ["update", "--yes", "--json"], ["codex", "--model", "login"], ["internal", "claude-shim-prepare", "--", "--model", "--help"],
      ["service"], ["service", "install"], ["service", "start"], ["service", "repair"], ["service", "--native", "install"],
      // Arguments that only look like a request for help belong to the started program.
      ["claude"], ["claude", "--", "--help"], ["codex"], ["codex", "exec", "--", "--help"], ["codex", "exec", "--help"],
      ["internal", "claude-shim-prepare", "--"], ["internal", "claude-shim-prepare", "--", "hello"], ["internal", "claude-shim-launch", "--", "-p", "hello"],
    ];
    const NEVER_STARTS = [
      "__refresh-version", "__startup-health", "__tray-host", "__update-badge", "access", "account", "advisor", "agent", "agy-task", "alias", "api",
      "api-key", "batch", "budget", "capabilities", "catalog", "chatgpt", "claude-shim", "client", "cmd", "codex-provider", "codex-shim", "combo",
      "commandcode", "companion", "config", "connect", "connections", "debug", "doctor", "effort", "eject", "export", "fallback", "grok", "health",
      "hub", "init", "inspect", "integration", "lab", "link", "login", "logout", "logs", "media", "memory", "message", "model", "models", "observe",
      "provider", "quota", "ready", "recover-history", "remote-workspace", "remove", "resolve", "restore", "route", "safety", "setup", "skills",
      "status", "stop", "storage", "sync-cache", "system", "telemetry", "tray", "uninstall", "usage", "v2", "zcode",
    ];
    const NO_START = [
      [], ["status"], ["stop"], ["doctor"], ["update", "--plan", "--json"], ["update", "--help"], ["gui", "pair"], ["disconnect", "--orphaned-token"], ["disconnect", "zcode"], ["claude", "desktop"], ["claude", "config"], ["service", "claim"], ["claude-shim", "uninstall"], ["internal", "codex-exec-target", "--", "/bin/true"],
      ["start", "--help"], ["start", "help"], ["claude", "--help"], ["service", "help"], ["service", "status"], ["service", "--json", "status"], ["service", "stop"], ["service", "uninstall"],
      ["codex", "help"], ["codex", "--help"], ["codex", "--version"], ["codex", "login"], ["codex", "--model", "x", "--help"], ["internal", "claude-shim-prepare", "--", "--model", "x", "--help"], ["internal", "claude-shim-launch", "--", "-p", "--help"], ["internal", "claude-shim-prepare", "--", "--version"], ["internal", "claude-shim-prepare", "--", "doctor"],
    ];

    test("agrees with the parsers of the CLI about which arguments ask for help", () => {
      for (const args of STARTS) {
        expect(parseCliHead(args).kind, args.join(" ")).toBe("command");
        if (args[0] === "codex") expect(codexFastPathReason(args.slice(1)), args.join(" ")).toBeNull();
      }
      for (const args of NO_START.filter(([command, first]) => command === "start" || command !== "codex" && ["help", "--help"].includes(first!))) expect(parseCliHead(args).kind, args.join(" ")).toBe("help");
      for (const args of NO_START.filter(([command]) => command === "codex")) expect(codexFastPathReason(args.slice(1)), args.join(" ")).not.toBeNull();
    });

    test("knows every CLI file that starts a proxy", () => {
      const starters = readdirSync(repoPath("src/cli")).filter(name => name.endsWith(".ts")
        && /startArgv\(|[sS]elfLaunchArgv\(\["start"/.test(readFileSync(repoPath("src/cli", name), "utf8")));
      // claude, codex, gui (dispatch), start, ensure, restart, tray, sync and disconnect (index), mcode and mmx, opencode, and the update's own restart.
      // A new file here needs its command in STARTS_PROXY of src/update/npm-state-snapshot.mjs.
      expect(starters.sort()).toEqual(["claude.ts", "codex-launcher.ts", "dispatch.ts", "index.ts", "minimax.ts", "opencode.ts", "update-restart.ts"]);
    });

    const fence = (dir: string, state: string) => writeFileSync(join(dir, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "needed-0001", state }));

    test.each(["in-progress", "failed"])("is refused while the fence says %s, and allowed after the folder was moved away", state => {
      seed();
      const { path } = take("needed-0001");
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
      fence(path, state);
      for (const args of STARTS) {
        const refusal = interruptedRestoreRefusal(args, home);
        expect(refusal, args.join(" ")).toContain("Nothing was started");
        expect(refusal).toContain(path);
        // The files may be mixed, so keeping them as they are is never offered.
        expect(refusal).toContain("Do not copy or move any of its files into place by hand");
        expect(refusal).not.toContain("as they are now");
      }
      for (const args of NO_START) expect(interruptedRestoreRefusal(args, home), args.join(" ")).toBeNull();
      renameSync(path, join(root, "moved"));
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
    });

    test("names the folder as the snapshot recorded it, also when the home is reached through another path", () => {
      seed();
      const { path } = take("needed-0001"), alias = join(root, "alias");
      fence(path, "failed");
      // As with a short Windows name (RUNNER~1), the same folder has a second spelling.
      symlinkSync(home, alias, process.platform === "win32" ? "junction" : "dir");
      const refusal = interruptedRestoreRefusal(["start"], alias);
      expect(refusal).toContain(path);
      expect(refusal).not.toContain(alias);
      expect(refusal).toBe(interruptedRestoreRefusal(["start"], home));
    });

    test("is refused for an attempt whose manifest cannot be read, but not for one that never swapped", () => {
      seed();
      const { path } = take("needed-0001");
      writeFileSync(join(path, "update-snapshot-manifest.json"), "damaged");
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
      fence(path, "in-progress");
      expect(interruptedRestoreRefusal(["start"], home)).toContain(path);
      fence(path, "creating");
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
    });

    test.each([
      ["is damaged", (path: string) => writeFileSync(path, '{"schema":1,"state":"in-pro')],
      ["cannot be read", (path: string) => { rmSync(path); mkdirSync(path); }],
      ["is a link without a target", (path: string) => { rmSync(path); symlinkSync(join(root, "gone"), path); }],
      ["holds an unknown state", (path: string) => writeFileSync(path, JSON.stringify({ schema: 2, state: "resuming" }))],
      ["is gone from a finished snapshot", (path: string) => rmSync(path)],
      ["has another format", (path: string) => writeFileSync(path, JSON.stringify({ schema: 2, attemptId: "needed-0001", state: "complete" }))],
      ["belongs to another attempt", (path: string) => writeFileSync(path, JSON.stringify({ schema: 1, attemptId: "needed-0009", state: "complete" }))],
    ].filter(([name]) => process.platform !== "win32" || !String(name).includes("link")) as [string, (path: string) => void][])("is refused when the fence %s", (_name, damage) => {
      seed();
      const { path } = take("needed-0001");
      damage(join(path, "update-snapshot-fence.json"));
      const refusal = interruptedRestoreRefusal(["start"], home);
      expect(refusal).toContain("cannot be ruled out");
      expect(refusal).toContain(path);
      expect(interruptedRestoreRefusal(["status"], home)).toBeNull();
      // An attempt that is known to be interrupted is named first.
      const second = take("needed-0002");
      fence(second.path, "in-progress");
      expect(interruptedRestoreRefusal(["start"], home)).toContain(second.path);
    });

    test.skipIf(process.platform === "win32")("is refused when the backups or an attempt are a link without a target", () => {
      const backups = join(home, "backups");
      mkdirSync(backups);
      symlinkSync(join(root, "gone"), join(backups, "update-needed-0001"));
      expect(interruptedRestoreRefusal(["start"], home)).toContain("update-needed-0001");
      rmSync(backups, { recursive: true });
      symlinkSync(join(root, "gone"), backups);
      expect(interruptedRestoreRefusal(["start"], home)).toContain("cannot be read");
    });

    test("is allowed for an attempt that was killed before it wrote its fence", () => {
      const attempt = join(home, "backups", "update-needed-0001");
      mkdirSync(attempt, { recursive: true });
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
      writeFileSync(join(attempt, "update-snapshot-fence.json.tmp-1"), "");
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
    });

    test("an updater may start a proxy only without an unfinished restore, asked each time", () => {
      seed();
      const { path } = take("needed-0001"), asked: string[] = [];
      let allowed = true;
      const mayStart = startAuthorizer(kind => { asked.push(kind); return allowed; }, () => home);
      expect(mayStart("service")).toBe(true);
      fence(path, "failed");
      expect(mayStart("service")).toBe(false);
      fence(path, "complete");
      expect(mayStart("runtime")).toBe(true);
      allowed = false;
      expect(mayStart("runtime")).toBe(false);
      expect(asked).toEqual(["service", "service", "runtime", "runtime"]);
    });

    test.each(["bin/ocx.mjs", "src/update/index.ts"])("every start in %s asks that", file => {
      // The launcher keeps its service starts in a module of its own.
      const source = readFileSync(repoPath(file), "utf8") + (file === "bin/ocx.mjs" ? readFileSync(repoPath("src/update/launcher-service-flow.mjs"), "utf8") : "");
      const starts = [...source.matchAll(/guardedSpawn(?:Sync)?\((\S+), "\w+", [^\n]*(?:"start"|service\w*Args)/g)];
      expect(starts.length).toBe(4);
      expect(starts.map(match => match[1])).toEqual(["mayStart", "mayStart", "mayStart", "mayStart"]);
      expect([...source.matchAll(/restartServiceManagerJob\(\{\}, ([^)]*)\)/g)].map(match => match[1])).toEqual(["mayStart"]);
    });

    test("every command of the CLI is known to start a proxy or not to", () => {
      seed();
      fence(take("needed-0001").path, "in-progress");
      // A new command belongs here only if it can neither start nor restart a proxy. Otherwise it goes into
      // STARTS_PROXY of src/update/npm-state-snapshot.mjs.
      expect(commandNames().filter(name => interruptedRestoreRefusal([name], home) === null && !NEVER_STARTS.includes(name))).toEqual([]);
      expect(NEVER_STARTS.filter(name => interruptedRestoreRefusal([name], home) !== null)).toEqual([]);
    });

    test("is allowed without any backups, also when that name is a file", () => {
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
      writeFileSync(join(home, "backups"), "");
      expect(interruptedRestoreRefusal(["start"], home)).toBeNull();
    });
  });

  test("retiring after the update lease was released leaves the attempt of another updater alone", () => {
    seed();
    const first = take("first-0001"), second = take("second-0001");
    // The other updater is still copying, then has finished its snapshot, and then swaps.
    const other = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "other-0001", now: () => { commit(first); return ""; } });
    expect(kept()).toEqual(["update-first-0001", "update-other-0001", "update-second-0001"]);
    commit(second);
    expect(kept()).toEqual(["update-other-0001", "update-second-0001"]);
    markStateSnapshotSwapped(other);
    expect(readSnapshotManifest(other.path).attemptId).toBe("other-0001");
  });

  test("an update that retires its snapshot late keeps the snapshot of the later update", () => {
    seed();
    const early = take("order-0002"), late = take("order-0001");
    commit(late);
    expect(kept()).toEqual(["update-order-0001", "update-order-0002"]);
    commit(early);
    expect(kept()).toEqual(["update-order-0001"]);
    take("order-0000");
    expect(kept()).toEqual(["update-order-0000", "update-order-0001"]);
  });

  test("retiring keeps the retired attempt itself when the clock went back", () => {
    seed();
    const older = take("clock-0001");
    commit(older);
    utimesSync(older.path, new Date(4e12), new Date(4e12));
    commit(take("clock-0002"));
    expect(kept()).toEqual(["update-clock-0002"]);
  });

  test("a snapshot that could not be completed keeps no copies of user state and does not pile up", () => {
    seed();
    const secret = join(home, "link/client-link.json");
    rmSync(secret); mkdirSync(secret); // config.json is copied before this entry is refused
    for (const id of ["broken-0001", "broken-0002", "broken-0003", "broken-0004"]) {
      expect(() => take(id)).toThrow(/not a regular file/);
      expect(readdirSync(join(home, "backups", "update-" + id))).toEqual(["update-snapshot-fence.json"]);
    }
    expect(JSON.parse(readFileSync(join(home, "backups/update-broken-0004/update-snapshot-fence.json"), "utf8"))).toMatchObject({ attemptId: "broken-0004", state: "incomplete" });
    expect(kept()).toEqual(["update-broken-0004"]);
    rmSync(secret, { recursive: true });
    commit(take("whole-0001"));
    expect(kept()).toEqual(["update-whole-0001"]);
  });

  test("never overwrites the first clean snapshot on a retry", () => {
    seed();
    const first = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0002" });
    const firstHash = readSnapshotManifest(first.path).entries.find((entry: any) => entry.source === "config.json").sha256;
    write(join(home, "config.json"), { changed: true });
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0002" })).toThrow();
    const after = readSnapshotManifest(first.path).entries.find((entry: any) => entry.source === "config.json").sha256;
    expect(after).toBe(firstHash);
  });

  test("write failure leaves no accepted complete snapshot", () => {
    seed();
    writeFileSync(join(home, "backups"), "not-a-directory");
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0003" })).toThrow();
  });

  test("preserves current readable config and newer credentials while restoring idempotently", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0004" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated" } }, apiKeys: [{ id: "new", key: "new" }], pausedCodexAccountIds: ["new"], userPreference: "edited-during-probation" });
    write(join(home, "auth.json"), { accessToken: "rotated" });
    write(join(home, "codex-accounts.json"), { account: "rotated" });
    const restored = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(restored.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8"))).toMatchObject({ userPreference: "edited-during-probation", providers: { mine: { apiKey: "rotated" } } });
    expect(JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))).toEqual({ accessToken: "rotated" });
    expect(JSON.parse(readFileSync(join(home, "codex-accounts.json"), "utf8"))).toEqual({ account: "rotated" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
  });

  test("restores a same-format corrupted registered file and preserves its live bytes in the attempt", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005a" });
    write(join(home, "link/client-link.json"), { linkId: "lnk_0123456789abcdef", alias: "corrupted-by-N", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
    const result = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "link/client-link.json"), "utf8")).linkId).toBe("lnk_0123456789abcdef");
    expect(existsSync(join(snapshot.path, "live/opencodex-home/link/client-link.json"))).toBe(true);
  });

  test("fails closed when the current Child key no longer matches the snapshotted Child state", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005n" });
    writeFileSync(join(home, "child/link-key"), "rotated-child-key\n", { mode: 0o600 });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(JSON.parse(readFileSync(join(home, "child/state.json"), "utf8")).tokenFingerprint).toBe(createHash("sha256").update("child-link-key").digest("hex"));
  });

  test("restores a client-initiated link that has no native Child state", () => {
    seed();
    rmSync(join(home, "child/state.json"));
    write(join(home, "link/child-initiated.json"), { linkId: "lnk_0123456789abcdef", initiatedBy: "client" });
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005p" });
    write(join(home, "link/client-link.json"), { linkId: "lnk_0123456789abcdef", alias: "replaced", hubHostKeyFingerprint: "SHA256:" + "a".repeat(32), peerListenerPort: 1001, tunnelPort: 2001 });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "link/client-link.json"), "utf8")).linkId).toBe("lnk_0123456789abcdef");
    rmSync(join(home, "link/client-link.json"));
    rmSync(join(home, "link/child-initiated.json"));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/live connection evidence/);
  });

  test("restores a native Child home without client-link sidecar state", () => {
    seed();
    rmSync(join(home, "link/client-link.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005-native" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(existsSync(join(home, "child/state.json"))).toBe(true);
  });

  test("removes a restore-registered file created after the snapshot", () => {
    seed();
    rmSync(join(home, "child/state.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005i" });
    write(join(home, "child/state.json"), { linkId: "created-by-N" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(existsSync(join(home, "child/state.json"))).toBe(false);
  });

  test("restores incompatible config from the snapshot while keeping current API keys", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005b" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated", headers: { "x-dsh-auth-token": "new-header-secret" } } }, apiKeys: [{ id: "new", key: "new" }], pausedCodexAccountIds: ["new"],
      codexAccounts: [{ id: "new-account" }], quotaResetNotify: { webhookUrl: "https://new.example/hook" }, userPreference: "N-change",
    });
    const result = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8"))).toMatchObject({
      userPreference: "before", providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated", headers: { "x-dsh-auth-token": "new-header-secret" } } }, apiKeys: [{ id: "new", key: "new" }],
      codexAccounts: [{ id: "new-account" }], quotaResetNotify: { webhookUrl: "https://new.example/hook" },
    });
  });

  test("fails closed for strict spend and subscription policies", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005-policy-strict" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      spend: { root: { maxTokens: 1000, futureBudget: 50 } },
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/spend/);
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      codexFailureWindow: "future-policy", codexPinnedTransientPolicy: "future-policy", codexReserveMigration: Number.MAX_SAFE_INTEGER + 1,
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/codex/);
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", headers: { Authorization: "Bearer synthetic" } } } });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/headers/);
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } }, chatgptDesktop: { spendCredits: false, futureConsent: true } });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/chatgptDesktop/);
    write(join(home, "config.json"), { proxy: { broken: true }, pool: { kernel: "bad" }, routingProfiles: { broken: { candidates: [] } } });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/proxy|pool|routingProfiles/);
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      spend: { root: { maxTokens: Number.MAX_SAFE_INTEGER + 1 }, identity: { maxTokens: 1000 } },
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/spend/);
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } },
      subscriptionReserve: { soft: 0.9, hard: 0.8, futurePolicy: true },
    });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/subscriptionReserve/);
  });

  test("keeps the current provider endpoint with rotated credentials", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005m" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://new.example/v1", authMode: "key", apiKey: "rotated", githubCopilotHost: "https://new.ghe.example", anthropicOAuthInstance: "anthropic2" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    const result = restoreState({ home, roots: roots(), snapshotDir: snapshot.path });
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).providers.mine).toMatchObject({
      adapter: "openai", baseUrl: "https://new.example/v1", authMode: "key", apiKey: "rotated", githubCopilotHost: "https://new.ghe.example", anthropicOAuthInstance: "anthropic2",
    });
  });

  test("keeps defaultProvider aligned with providers retained during restore", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005n" });
    write(join(home, "config.json"), { defaultProvider: "beta", providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).defaultProvider).toBe("beta");
  });

  test("fails closed for a provider field absent from the older snapshot contract", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005o" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated", futureRoutingMode: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/cannot prove compatible/);
  });

  test.each([
    ["a provider with a future field", { defaultProvider: "acme-internal", providers: { "acme-internal": { adapter: "openai", baseUrl: "https://old.example", "acme-field": "acme-value" } } }],
    ["a provider with an unknown adapter", { defaultProvider: "acme-internal", providers: { "acme-internal": { adapter: "acme-adapter", baseUrl: "https://old.example" } } }],
    ["a combo with a removed provider", { providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } }, combos: { "acme-combo": { targets: [{ provider: "acme-internal", model: "acme-model" }] } } }],
    ["a redirect to a removed provider", { providers: { mine: { adapter: "openai", baseUrl: "https://old.example" } }, blockedModelRedirects: { "acme-model": "acme-internal/acme-model" } }],
  ])("a refusal because of %s names nothing from the config", (_name, config) => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005q" });
    write(join(home, "config.json"), config);
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    let error = "";
    try { restoreState({ snapshotDir: snapshot.path, home, roots: roots() }); } catch (cause) { error = (cause as Error).message; }
    expect(error).toMatch(/provider/);
    const fence = readFileSync(join(snapshot.path, "update-snapshot-fence.json"), "utf8");
    expect(JSON.parse(fence)).toMatchObject({ state: "failed", error });
    expect(fence).not.toContain("acme");
  });

  // The rules of v2.100.38, which reads both fields: src/config/provider-validation.ts there.
  test.each([
    [{ pinnedReasoningEffort: "high", modelPinnedReasoningEfforts: { "model-a": "none", "model-b": "ultra" } }, null],
    [{ pinnedReasoningEffort: "persistent" }, "pinnedReasoningEffort"],
    [{ pinnedReasoningEffort: null }, "pinnedReasoningEffort"],
    [{ modelPinnedReasoningEfforts: ["high"] }, "modelPinnedReasoningEfforts"],
    [{ modelPinnedReasoningEfforts: { "model-a": "future" } }, "modelPinnedReasoningEfforts"],
    [{ modelPinnedReasoningEfforts: { " ": "high" } }, "modelPinnedReasoningEfforts"],
    [{ modelPinnedReasoningEfforts: { "model-a": "high", "model-a ": "low" } }, "modelPinnedReasoningEfforts"],
    [{ modelPinnedReasoningEfforts: { constructor: "high" } }, "modelPinnedReasoningEfforts"],
  ] as [object, string | null][])("keeps effort pins that were added after the update only if the previous version reads them (%j)", (pins, refused) => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005r" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", ...pins } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    const restore = () => restoreState({ snapshotDir: snapshot.path, home, roots: roots() });
    if (refused) expect(restore).toThrow("a current provider: " + refused + " has an invalid value");
    else {
      expect(restore()).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).providers.mine).toMatchObject(pins);
    }
  });

  test.skipIf(process.platform === "win32")("an attempt whose folder cannot be made durable leaves no empty folder behind", () => {
    seed();
    const preload = join(root, "sync-fails.cjs");
    writeFileSync(preload, "const fs = require('node:fs'), open = fs.openSync, sync = fs.fsyncSync, paths = new Map();"
      + "fs.openSync = (path, ...rest) => { const fd = open(path, ...rest); paths.set(fd, String(path)); return fd; };"
      + "fs.fsyncSync = fd => { if (/update-attempt-\\d+$/.test(paths.get(fd))) throw Object.assign(new Error('sync failed'), { code: 'EIO' }); return sync(fd); };"
      + "require('node:module').syncBuiltinESMExports();");
    const script = "import { createStateSnapshot } from " + JSON.stringify(repoPath("src/update/state-snapshot.mjs")) + ";"
      + "for (let i = 1; i <= 3; i++) try { createStateSnapshot({ home: " + JSON.stringify(home) + ", attemptId: 'attempt-000' + i }); process.exit(3); } catch (error) { if (error.code !== 'EIO') throw error; }";
    const run = spawnSync("node", ["--require", preload, "--input-type=module", "-e", script], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(readdirSync(join(home, "backups"))).toEqual([]);
  });

  test("fails closed when current routing sections reference a deleted provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005p" });
    write(join(home, "config.json"), {
      defaultProvider: "beta",
      providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } },
      customModels: [{ provider: "alpha", modelId: "old-model" }],
      routingProfiles: { old: { candidates: [{ provider: "alpha", model: "old-model" }] } },
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/removed provider/);
  });

  test("keeps readable legacy selectors for providers removed during probation", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005p-readable" });
    write(join(home, "config.json"), {
      defaultProvider: "mine",
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated" } },
      subagentModels: ["gone/model"],
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).subagentModels).toEqual(["gone/model"]);
  });

  test("fails closed when a combo target references a deleted provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005r" });
    write(join(home, "config.json"), {
      defaultProvider: "beta",
      providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } },
      combos: { route: { targets: [{ provider: "alpha", model: "old-model" }] } },
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/removed provider/);
  });

  test("fails closed when a combo decision model references a deleted provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005t" });
    write(join(home, "config.json"), {
      defaultProvider: "beta",
      providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } },
      combos: { route: { strategy: "jev", targets: [{ provider: "beta", model: "model" }], decisionModel: "alpha/removed-model" } },
    });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/removed provider/);
  });

  test("does not resurrect a deleted defaultProvider", () => {
    seed();
    write(join(home, "config.json"), { defaultProvider: "mine", providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" }, openai: { adapter: "openai", baseUrl: "https://openai.example", apiKey: "old" } } });
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005u" });
    write(join(home, "config.json"), { providers: { beta: { adapter: "openai", baseUrl: "https://beta.example", apiKey: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/defaultProvider/);
  });

  test("rejects an invalid value or missing required field on a new provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005s" });
    write(join(home, "config.json"), { providers: { fresh: { adapter: "openai", baseUrl: { future: "https://fresh.example" } } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/baseUrl/);
  });

  test("fails closed for an unrecognized field on a newly added provider", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005q" });
    write(join(home, "config.json"), { defaultProvider: "fresh", providers: { fresh: { adapter: "openai", baseUrl: "https://fresh.example", futureRoutingMode: "new" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow(/cannot prove compatible/);
  });

  test("keeps deleted credentials and providers deleted during probation", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005c" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { defaultProvider: "openai", providers: { openai: { adapter: "openai", baseUrl: "https://openai.example" } }, pausedCodexAccountIds: [], userPreference: "edited" });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    const current = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(current.providers).toEqual({ openai: { adapter: "openai", baseUrl: "https://openai.example" } });
    expect(current.apiKeys).toBeUndefined();
    expect(current.pausedCodexAccountIds).toEqual([]);
  });

  test("keeps a newly added provider structurally valid while restoring incompatible config", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005j" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { defaultProvider: "fresh", providers: { fresh: { adapter: "openai", baseUrl: "https://example.test", apiKey: "new" } } });
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).providers.fresh).toEqual({ adapter: "openai", baseUrl: "https://example.test", apiKey: "new" });
  });

  test("preserves and deletes artificial-analysis API keys during incompatible config restore", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005k" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, codexRoleCapability: { artificialAnalysis: { apiKey: "rotated" } } });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).codexRoleCapability.artificialAnalysis.apiKey).toBe("rotated");
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, codexRoleCapability: {} });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    const retrySnapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005m" });
    write(join(home, "config.json"), { providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } }, codexRoleCapability: {} });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: retrySnapshot.path }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).codexRoleCapability.artificialAnalysis).toBeUndefined();
  });

  test("fails closed when config was absent before update and N creates incompatible credentials", () => {
    seed();
    rmSync(join(home, "config.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005d" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { newShape: true });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(existsSync(join(home, "config.json"))).toBe(true);
  });

  test("fails closed when a pre-contract snapshot cannot safely replace a newer manifest", () => {
    seed();
    rmSync(join(home, "state-manifest.json"));
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005h" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), { newShape: true });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(existsSync(join(home, "state-manifest.json"))).toBe(true);
  });

  test("rejects malformed authoritative format metadata and permits rebuild stores", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005e" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: "unknown", kind: "authoritative", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    write(join(home, "state-manifest.json"), manifestWith({ "derived-new": { rollback: "rebuild", note: "no format" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
    write(join(home, "state-manifest.json"), manifestWith({ "derived-new": { kind: "derived", note: "no format" } }));
    expect(restoreState({ home, roots: roots(), snapshotDir: snapshot.path }).ok).toBe(true);
  });

  test("rejects a snapshot entry with mode bits outside the POSIX permission mask", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005n" });
    const manifestPath = join(snapshot.path, "update-snapshot-manifest.json");
    const markerPath = join(snapshot.path, "update-snapshot-complete.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.entries[0].mode = 0o10000;
    const manifestBytes = Buffer.from(JSON.stringify(manifest) + "\n");
    writeFileSync(manifestPath, manifestBytes);
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    marker.manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    writeFileSync(markerPath, JSON.stringify(marker) + "\n");
    expect(() => readSnapshotManifest(snapshot.path)).toThrow();
  });

  test("refuses a known reader range for an unknown derived store at a newer format", () => {
    seed();
    const readerContract = { ...contract, reads: { ...contract.reads, "derived-new": [1, 1] } };
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract, attemptId: "attempt-0005q" });
    write(join(home, "state-manifest.json"), manifestWith({ "derived-new": { format: 2, minReader: 2, kind: "derived", rollback: "keep" } }));
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
  });

  test("fails closed for a corrupt config before publishing restored stores", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005f" });
    writeFileSync(join(home, "config.json"), "not-json\n");
    write(join(home, "state-manifest.json"), manifestWith({
      config: { format: 2, kind: "authoritative", rollback: "keep" }, "client-link-state": { format: 2, kind: "authoritative", rollback: "restore" },
    }));
    write(join(home, "link/client-link.json"), { linkId: "new" });
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(readFileSync(join(home, "config.json"), "utf8")).toContain("not-json");
  });

  test("restore fails closed for a changed snapshot file and keeps the target untouched", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005" });
    const target = join(home, "link/client-link.json");
    write(target, { current: true });
    writeFileSync(join(snapshot.path, "files/opencodex-home/link/client-link.json"), "tampered\n");
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
    expect(readFileSync(target, "utf8")).toContain("current");
  });

  test("validates the completion marker attempt and entry count", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005g" });
    const marker = JSON.parse(readFileSync(join(snapshot.path, "update-snapshot-complete.json"), "utf8"));
    marker.attemptId = "attempt-other";
    writeFileSync(join(snapshot.path, "update-snapshot-complete.json"), JSON.stringify(marker) + "\n");
    expect(() => restoreState({ home, roots: roots(), snapshotDir: snapshot.path })).toThrow();
  });

  test("refuses a symlinked backups parent", () => {
    if (process.platform === "win32") return;
    seed();
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(home, "backups"));
    expect(() => createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0005l" })).toThrow();
  });

  test("does not include consumed-use records or snapshot internals as source entries", () => {
    seed();
    const snapshot = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-0006" });
    const sources = (readSnapshotManifest(snapshot.path).entries as any[]).map(entry => entry.source);
    expect(sources.some(source => /spend|reset|auth|accounts/.test(source))).toBe(false);
    expect(sources.some(source => source.includes("update-snapshot"))).toBe(false);
  });

  test("registry has the exact restorable rows from the source table", () => {
    const source = readFileSync(new URL("../../src/state/formats.ts", import.meta.url), "utf8");
    const rows = [...source.matchAll(/restorable\("([^"]+)",\s*"([^"]+)",/g)].map(match => [match[1], match[2]]);
    expect(RESTORABLE_STATE_STORES.map(row => [row.id, row.filename])).toEqual(rows);
  });

  test.skipIf(process.platform !== "win32")("hardens Windows ACLs for >260-char snapshot and restore paths", () => {
    const longBase = mkdtempSync(join(tmpdir(), "ocx-state-long-"));
    // Three 80-char segments keep snapshot/restore targets >260/>300 chars even when tmpdir() is short (e.g. D:\a\_temp or C:\Temp).
    const longHome = join(longBase, "a".repeat(80), "b".repeat(80), "c".repeat(80));
    try {
      mkdirSync(longHome, { recursive: true, mode: 0o700 });
      write(join(longHome, "config.json"), {
        providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "old" } },
        apiKeys: [{ id: "old", key: "old" }],
        userPreference: "before",
      });
      write(join(longHome, "state-manifest.json"), manifestWith());

      const snapshot = createStateSnapshot({ home: longHome, roots: {}, readerContract: contract, attemptId: "attempt-long-0001" });
      const snapshotConfig = join(snapshot.path, "files/opencodex-home/config.json");
      expect(snapshot.path.length).toBeGreaterThan(260);
      expect(snapshotConfig.length).toBeGreaterThan(300);
      expect(readSnapshotManifest(snapshot.path).attemptId).toBe("attempt-long-0001");

      const system32 = trustedWindowsSystemDirectory();
      const whoami = spawnSync(join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
      const ownerSid = String(whoami.stdout ?? "").match(/S-\d-\d+(?:-\d+)+/i)?.[0];
      expect(ownerSid).toBeTruthy();
      const hasSid = (target: string, sid: string) => {
        const namespaced = toNamespacedPath(resolve(target));
        const res = spawnSync(join(system32, "icacls.exe"), [namespaced, "/findsid", `*${sid}`], { encoding: "utf8", windowsHide: true });
        expect(res.status, res.stderr).toBe(0);
        return icaclsNamesPath(String(res.stdout ?? ""), namespaced);
      };
      const assertPrivateAcl = (target: string) => {
        expect(hasSid(target, ownerSid!)).toBe(true);
        for (const broad of ["S-1-1-0", "S-1-5-32-545", "S-1-5-11"]) expect(hasSid(target, broad)).toBe(false);
      };
      assertPrivateAcl(snapshot.path);
      assertPrivateAcl(snapshotConfig);

      write(join(longHome, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
      write(join(longHome, "config.json"), {
        providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated" } },
        apiKeys: [{ id: "new", key: "new" }],
        userPreference: "edited-by-N",
      });
      const restored = restoreState({ home: longHome, roots: {}, snapshotDir: snapshot.path });
      expect(restored).toMatchObject({ ok: true, attemptId: "attempt-long-0001" });
      expect(JSON.parse(readFileSync(join(longHome, "config.json"), "utf8"))).toMatchObject({
        userPreference: "before",
        providers: { mine: { apiKey: "rotated" } },
        apiKeys: [{ id: "new", key: "new" }],
      });
      const liveConfig = join(snapshot.path, "live/opencodex-home/config.json");
      expect(liveConfig.length).toBeGreaterThan(300);
      expect(existsSync(liveConfig)).toBe(true);
      assertPrivateAcl(join(longHome, "config.json"));
      assertPrivateAcl(liveConfig);
    } finally {
      rmSync(toNamespacedPath(longBase), { recursive: true, force: true });
    }
    expect(existsSync(toNamespacedPath(longBase))).toBe(false);
  }, 30_000);

  test.skipIf(process.platform !== "win32")("works in a home directory whose name icacls does not print in UTF-8", () => {
    home = join(root, "\uD64D\uAE38\uB3D9 \u00FC", "\uC624\uD508");
    seed();
    const snapshot = createStateSnapshot({ home, roots: {}, readerContract: contract, attemptId: "attempt-name-0001" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    expect(restoreState({ home, roots: {}, snapshotDir: snapshot.path })).toMatchObject({ ok: true, attemptId: "attempt-name-0001" });
    // A grant to everybody is still noticed there, also on a path that ends in such a name.
    const icacls = (...args: string[]) => String(spawnSync(join(trustedWindowsSystemDirectory(), "icacls.exe"), [home, ...args], { encoding: "utf8", windowsHide: true }).stdout);
    expect(icaclsNamesPath(icacls("/findsid", "*S-1-1-0"), home)).toBe(false);
    icacls("/grant", "*S-1-1-0:(R)");
    expect(icaclsNamesPath(icacls("/findsid", "*S-1-1-0"), home)).toBe(true);
    icacls("/remove:g", "*S-1-1-0");
    expect(icaclsNamesPath(icacls("/findsid", "*S-1-1-0"), home)).toBe(false);
  }, 30_000);

  test.skipIf(process.platform !== "win32")("preserves non-secret icacls exit and error diagnostics for snapshot and restore failures", () => {
    seed();
    const valid = createStateSnapshot({ home, roots: roots(), readerContract: contract, attemptId: "attempt-diag-base" });
    write(join(home, "state-manifest.json"), manifestWith({ config: { format: 3, minReader: 3, kind: "authoritative", rollback: "keep" } }));
    write(join(home, "config.json"), {
      providers: { mine: { adapter: "openai", baseUrl: "https://old.example", apiKey: "rotated" } },
      apiKeys: [{ id: "new", key: "new" }],
      userPreference: "edited-by-N",
    });
    const preload = join(root, "mock-icacls.cjs");
    writeFileSync(preload, `
const cp = require("node:child_process");
const realSpawnSync = cp.spawnSync;
globalThis.__icaclsTargets = [];
cp.spawnSync = (file, args, options) => {
  if (typeof file === "string" && file.toLowerCase().endsWith("icacls.exe")) {
    globalThis.__icaclsTargets.push(args?.[0]);
    const mode = process.env.OCX_TEST_ICACLS_MODE;
    if (mode === "exit3") {
      return { status: 3, signal: null, error: undefined, stdout: "", stderr: "C:\\\\Users\\\\secret-operator\\\\ocx\\\\config.json: The system cannot find the path specified.\\r\\n" };
    }
    if (mode === "timeout") {
      return { status: null, signal: "SIGTERM", error: Object.assign(new Error("spawnSync C:\\\\Users\\\\secret-operator\\\\icacls.exe ETIMEDOUT"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" };
    }
    if (mode === "findsid5" && Array.isArray(args) && args.includes("/findsid")) {
      return { status: 5, signal: null, error: undefined, stdout: "", stderr: "C:\\\\Users\\\\secret-operator\\\\denied" };
    }
  }
  return realSpawnSync(file, args, options);
};
require("node:module").syncBuiltinESMExports();
`);
    const snapUrl = pathToFileURL(repoPath("src/update/state-snapshot.mjs")).href;
    const restoreUrl = pathToFileURL(repoPath("src/update/state-restore.mjs")).href;
    const runProbe = (mode: string, body: string) => {
      const res = spawnSync("node.exe", ["--require", preload, "--input-type=module", "-e", body], {
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, OCX_TEST_ICACLS_MODE: mode },
      });
      expect(res.status, res.stderr).toBe(0);
      return JSON.parse(res.stdout.trim());
    };

    const snapExit3 = runProbe("exit3", `
      import { createStateSnapshot } from ${JSON.stringify(snapUrl)};
      try {
        createStateSnapshot({ home: ${JSON.stringify(home)}, roots: {}, attemptId: "attempt-diag-exit3" });
        process.exit(2);
      } catch (err) {
        console.log(JSON.stringify({ code: err.code, message: err.message, targets: globalThis.__icaclsTargets }));
      }
    `);
    expect(snapExit3.code).toBe("EACL");
    expect(snapExit3.message).toContain("icacls.exe /inheritance:r");
    expect(snapExit3.message).toContain("(exit 3)");
    expect(snapExit3.message).not.toContain("secret-operator");
    expect(snapExit3.targets.length).toBeGreaterThan(0);
    expect(snapExit3.targets.every((t: string) => t.startsWith("\\\\?\\"))).toBe(true);

    const snapTimeout = runProbe("timeout", `
      import { createStateSnapshot } from ${JSON.stringify(snapUrl)};
      try {
        createStateSnapshot({ home: ${JSON.stringify(home)}, roots: {}, attemptId: "attempt-diag-timeout" });
        process.exit(2);
      } catch (err) {
        console.log(JSON.stringify({ code: err.code, message: err.message }));
      }
    `);
    expect(snapTimeout.code).toBe("EACL");
    expect(snapTimeout.message).toContain("icacls.exe /inheritance:r");
    expect(snapTimeout.message).toContain("(signal SIGTERM, error ETIMEDOUT)");
    expect(snapTimeout.message).not.toContain("secret-operator");

    const snapFindSid = runProbe("findsid5", `
      import { createStateSnapshot } from ${JSON.stringify(snapUrl)};
      try {
        createStateSnapshot({ home: ${JSON.stringify(home)}, roots: {}, attemptId: "attempt-diag-findsid" });
        process.exit(2);
      } catch (err) {
        console.log(JSON.stringify({ code: err.code, message: err.message }));
      }
    `);
    expect(snapFindSid.code).toBe("EACL");
    expect(snapFindSid.message).toBe("Windows ACL SID verification failed (exit 5)");
    expect(snapFindSid.message).not.toContain("secret-operator");

    const restoreExit3 = runProbe("exit3", `
      import { restoreState } from ${JSON.stringify(restoreUrl)};
      const res = restoreState({ home: ${JSON.stringify(home)}, roots: ${JSON.stringify(roots())}, snapshotDir: ${JSON.stringify(valid.path)} });
      console.log(JSON.stringify({ ok: res.ok, error: res.error, targets: globalThis.__icaclsTargets }));
    `);
    expect(restoreExit3.ok).toBe(false);
    expect(restoreExit3.error).toContain("icacls.exe /inheritance:r");
    expect(restoreExit3.error).toContain("(exit 3)");
    expect(restoreExit3.error).not.toContain("secret-operator");
    expect(restoreExit3.targets.length).toBeGreaterThan(0);
    expect(restoreExit3.targets.every((t: string) => t.startsWith("\\\\?\\"))).toBe(true);
    for (const file of ["update-snapshot-fence.json", "update-snapshot-receipt.json"]) {
      const persisted = readFileSync(join(valid.path, file), "utf8");
      expect(persisted).toContain("icacls.exe /inheritance:r");
      expect(persisted).toContain("(exit 3)");
      expect(persisted).not.toContain("secret-operator");
    }
  }, 30_000);
});
