import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquireActivationLock, clearAbandonedActivationClaim, inspectActivationLock, journalLockPath,
} from "../../src/update/activation-journal.mjs";
import { repoPath } from "../helpers/repo-root";
import { selfStartIdentity } from "../../src/lib/process-holder.mjs";

const startId = process.platform === "linux" ? selfStartIdentity() : null;

let home: string;
let path: string;
const moduleUrl = pathToFileURL(repoPath("src/update/activation-journal.mjs")).href;
const claimPath = (target: string) => path + ".takeover." + target;
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const claims = () => readdirSync(join(home, "update")).filter(name => name.startsWith("journal.lock.takeover."));

beforeEach(() => {
  const root = repoPath(".tmp");
  mkdirSync(root, { recursive: true });
  home = mkdtempSync(join(root, "lock-chain-"));
  mkdirSync(join(home, "update"), { mode: 0o700 });
  path = journalLockPath(home);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function nodeOwner(script: string) {
  const run = spawnSync("node", ["--input-type=module", "-e",
    `import { acquireActivationLock } from ${JSON.stringify(moduleUrl)};
     const home = ${JSON.stringify(home)};
     ${script}`], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (run.status !== 0) throw new Error(run.stderr || String(run.error));
  return run.stdout.trim();
}

function abandoned() {
  nodeOwner("acquireActivationLock({ home });");
  return read(path);
}

function claim(target: string, owner: ReturnType<typeof read>, token = randomUUID()) {
  const { pid, startId, ownerScope, acquiredAt } = owner;
  mkdirSync(claimPath(target));
  writeFileSync(join(claimPath(target), "claim.json"), JSON.stringify({ pid, startId, ownerScope, acquiredAt, token }));
  return token;
}

describe("activation lock claim chain", () => {
  test("a contender killed before its claim is complete blocks no later one", () => {
    for (const point of ["the folder", "the empty file"]) {
      abandoned();
      const before = claims();
      const killed = spawnSync("node", ["--input-type=module", "-e", `import * as nodeFs from "node:fs";
        import { acquireActivationLock } from ${JSON.stringify(moduleUrl)};
        let inside = false;
        const die = () => { process.kill(process.pid, "SIGKILL"); };
        acquireActivationLock({ home: ${JSON.stringify(home)}, fs: {
          openSync(...args) {
            inside = String(args[0]).endsWith("claim.json");
            if (inside && ${point === "the folder"}) die();
            return nodeFs.openSync(...args);
          },
          writeFileSync(...args) { if (inside) die(); return nodeFs.writeFileSync(...args); },
        } });`], { encoding: "utf8", timeout: 10_000, windowsHide: true });
      expect(killed.status, killed.stderr).not.toBe(0);
      const left = claims();
      expect(left).toHaveLength(before.length + 1);
      expect(left.every(name => name.includes(".tmp."))).toBe(true);
      acquireActivationLock({ home }).release();
      expect(claims()).toEqual(left);
    }
  });

  test("a real Node contender cannot pass a Bun takeover of two dead claimants", () => {
    const dead = abandoned();
    const first = claim(dead.token, dead);
    const second = claim(first, dead);
    let observed;
    const held = acquireActivationLock({ home, fs: {
      renameSync(source: string, destination: string) {
        renameSync(source, destination);
        if (destination !== claimPath(second)) return;
        observed = {
          lock: read(path).token,
          first: read(join(claimPath(dead.token), "claim.json")).token,
          second: read(join(claimPath(first), "claim.json")).token,
          result: nodeOwner(`try { const lock = acquireActivationLock({ home }); lock.release(); console.log("acquired"); }
            catch (error) { console.log(error.code); }`),
        };
      },
    } });
    try {
      expect(observed).toEqual({ lock: dead.token, first, second, result: "EJOURNALBUSY" });
      held.assertHeld();
      expect(claims()).toEqual([]);
    } finally { held.release(); }
  }, 30_000);

  test("backs off when a live claim appears after publication without deleting the dead chain", () => {
    const dead = abandoned();
    const first = claim(dead.token, dead);
    const other = randomUUID();
    expect(() => acquireActivationLock({ home, fs: {
      renameSync(source: string, destination: string) {
        renameSync(source, destination);
        if (destination === claimPath(first)) claim(other, { ...dead, pid: process.pid, startId });
      },
    } })).toThrow(/PID/);
    expect(read(path)).toEqual(dead);
    expect(read(join(claimPath(dead.token), "claim.json")).token).toBe(first);
    expect(existsSync(claimPath(other))).toBe(true);
    expect(existsSync(claimPath(first))).toBe(false);
  });

  test("a paused contender cannot remove the winner when it resumes with an obsolete dead claim", () => {
    const dead = abandoned();
    claim(dead.token, dead);
    let winner: string | undefined;
    expect(() => acquireActivationLock({ home, fs: {
      openSync(file: string, flags: string, mode: number) {
        if (!winner && file.endsWith(".tmp")) {
          winner = nodeOwner("console.log(acquireActivationLock({ home }).token);");
        }
        return openSync(file, flags, mode);
      },
    } })).toThrow(/changed/);
    expect(winner).toBeTruthy();
    expect(read(path).token).toBe(winner);
    expect(claims()).toEqual([]);
  }, 30_000);

  test("a changed lock survives a contender that already published its successor claim", () => {
    const dead = abandoned();
    const newer = { ...dead, token: randomUUID() };
    expect(() => acquireActivationLock({ home, fs: {
      renameSync(source: string, destination: string) {
        renameSync(source, destination);
        if (destination === claimPath(dead.token)) writeFileSync(path, JSON.stringify(newer));
      },
    } })).toThrow();
    expect(read(path)).toEqual(newer);
    expect(claims()).toEqual([]);
  });

  test("explicit recovery cannot detach any link in the current lock's chain, even with force", () => {
    const dead = abandoned();
    const first = claim(dead.token, dead);
    claim(first, dead);
    for (const token of [dead.token, first]) {
      expect(() => clearAbandonedActivationClaim({ home, token, force: true })).toThrow();
    }
    expect(read(path)).toEqual(dead);
    expect(claims()).toHaveLength(2);
    unlinkSync(path);
    expect(clearAbandonedActivationClaim({ home, token: dead.token })).toBe(true);
    expect(clearAbandonedActivationClaim({ home, token: first })).toBe(true);
    expect(claims()).toEqual([]);
  });

  test("a failed replacement cleanup releases only its own lock and permits a retry", () => {
    const dead = abandoned();
    claim(dead.token, dead);
    let failed = false;
    expect(() => acquireActivationLock({ home, fs: {
      unlinkSync(file: string) {
        if (!failed && file.endsWith(".tmp") && existsSync(path) && read(path).token !== dead.token) {
          failed = true;
          throw new Error("injected cleanup failure");
        }
        unlinkSync(file);
      },
    } })).toThrow(/injected cleanup failure/);
    expect(failed).toBe(true);
    expect(existsSync(path)).toBe(false);
    const retry = acquireActivationLock({ home });
    retry.release();
    expect(readdirSync(join(home, "update"))).toEqual([]);
  });

  test("cleanup after failed publication leaves a different file with the same token intact", () => {
    let replacement: string | undefined;
    expect(() => acquireActivationLock({ home, fs: {
      unlinkSync(file: string) {
        if (file.endsWith(".tmp")) {
          replacement = readFileSync(path, "utf8");
          writeFileSync(path + ".other", replacement);
          renameSync(path + ".other", path);
          throw new Error("failed after link");
        }
        unlinkSync(file);
      },
    } })).toThrow(/failed after link/);
    expect(readFileSync(path, "utf8")).toBe(replacement);
  });

  test("cyclic claims and a malformed lock write preserve the dead lock", () => {
    const dead = abandoned();
    expect(() => acquireActivationLock({ home, fs: {
      writeFileSync(fd: number) { writeFileSync(fd, "{"); },
    } })).toThrow(/readback/);
    expect(read(path)).toEqual(dead);
    const first = claim(dead.token, dead);
    claim(first, dead, dead.token);
    expect(() => acquireActivationLock({ home })).toThrow(/cyclic/);
    expect(claims()).toHaveLength(2);
    expect(read(path)).toEqual(dead);
  });

  test("invalid writer identity and unreadable records cannot enter the protocol", () => {
    for (const options of [
      { processIdentity: { startTime: startId, ownerScope: {} } },
      { processIdentity: { startTime: "invalid", ownerScope: { host: "local" } } },
      { kind: "unknown" }, { leaseMs: Number.NaN },
    ]) {
      expect(() => acquireActivationLock({ home, ...options })).toThrow();
      expect(existsSync(path)).toBe(false);
    }
    const dead = abandoned();
    writeFileSync(path, JSON.stringify({ ...dead, startId: null }));
    if (process.platform === "linux") {
      expect(inspectActivationLock({ home }).status).toBe("unknown");
      expect(() => acquireActivationLock({ home })).toThrow();
    } else {
      expect(inspectActivationLock({ home }).status).toBe("gone");
      expect(inspectActivationLock({ home, ownScope: { host: "other" }, processAlive: () => false }).status).toBe("unknown");
      writeFileSync(path, JSON.stringify({ ...dead, pid: process.pid, startId: null }));
      expect(() => acquireActivationLock({ home, processAlive: () => false })).toThrow();
    }
  });
});
