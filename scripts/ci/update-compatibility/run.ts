import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { fingerprint, readPeers, stores, type Peers, type Store } from "./peers";

const repo = resolve(import.meta.dir, "../../..");
const probes = {
  M10: { targets: ["config"], implemented: ["U-04a"], pending: ["U-04b"] },
  M12: { targets: stores, implemented: ["U-03b", "U-04a"], pending: ["U-10b"] },
} as const;
const units = z.array(z.string().regex(/^U-\d{2}[ab]?$/)).refine(ids => new Set(ids).size === ids.length);
const text = z.string().trim().min(1);
const definition = z.strictObject({
  id: z.string(), local: text, peer: text, state: z.enum(["N-1", "N", "N+1"]), outcome: text,
  status: z.enum(["pending", "active"]), owningUnits: units, pending: units,
});

export function parseMatrix(input: unknown) {
  const rows = z.array(definition).length(14).parse(input);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.id, "M" + String(i + 1).padStart(2, "0"));
    assert.ok(row.owningUnits.length && row.pending.every(unit => row.owningUnits.includes(unit)));
    const active = Object.hasOwn(probes, row.id);
    assert.equal(row.status, active ? "active" : "pending");
    if (active) {
      const scope = probes[row.id as keyof typeof probes];
      assert.deepEqual(row.pending, scope.pending);
      assert.deepEqual(row.owningUnits, [...scope.implemented, ...scope.pending]);
    } else assert.deepEqual(row.pending, row.owningUnits);
  }
  return rows;
}

const hashes = z.record(z.string(), z.union([z.hash("sha256"), z.literal("absent")]));
const resultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("pass"), before: hashes, files: z.record(z.string(), text) }),
  z.strictObject({ status: z.literal("fail"), reason: z.enum(["unknown-fields", "startup", "mutation", "refusal", "bytes", "probe"]) }),
]);
type Result = Extract<z.infer<typeof resultSchema>, { status: "fail" }>
  | { status: "pass"; before: Record<string, string>; after: Record<string, string> };

// Process-wide caches, leases and deferred writers must never leak into another
// probe. A successful exit without a complete result is a failure too.
function probe(row: string, id: Store, peers: Peers, preload?: string): Result {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-peer-")));
  try {
    for (const folder of ["home", "ocx", "codex"]) mkdirSync(join(root, folder));
    const child = Bun.spawnSync([process.execPath, ...(preload ? ["--preload", preload] : []),
      join(import.meta.dir, "worker.ts"), row, id], {
      cwd: root, timeout: 45_000, stdin: Buffer.from(JSON.stringify(peers)),
      env: {
        HOME: join(root, "home"), USERPROFILE: join(root, "home"),
        OPENCODEX_HOME: join(root, "ocx"), CODEX_HOME: join(root, "codex"),
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_PROXY: "127.0.0.1,localhost",
      },
    });
    assert.ok(child.success);
    const result = resultSchema.parse(JSON.parse(readFileSync(join(root, "result.json"), "utf8")));
    if (result.status === "fail") return result;
    const { before, files } = result;
    for (const file of Object.values(files)) assert.ok(resolve(file).startsWith(join(root, "ocx") + sep));
    z.hash("sha256").parse(before.store);
    const after = fingerprint(files);
    if (row === "M12" && Object.keys(before).some(key => before[key] !== after[key])) {
      return { status: "fail", reason: "bytes" };
    }
    z.hash("sha256").parse(after.store);
    return { status: "pass", before, after };
  } catch {
    return { status: "fail", reason: "probe" };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

export function runMatrix(root: string, preload?: string) {
  const rows = parseMatrix(JSON.parse(readFileSync(join(root, "update-peer/matrix.json"), "utf8")));
  const commit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  assert.match(commit, /^[a-f0-9]{40}$/);
  let peers: Peers | undefined;
  try { peers = readPeers(root); } catch { /* Fail every dependent row below. */ }
  const fixtureHash = peers?.fixtureHash ?? null;
  const receipts = rows.map(row => {
    const details: Record<string, Result> = {};
    let status: "pass" | "fail" | "pending" = "pending";
    if (row.status === "active") {
      const { targets } = probes[row.id as keyof typeof probes];
      if (peers) {
        for (const id of targets) details[id] = probe(row.id, id, peers, preload);
      }
      status = targets.length > 0 && targets.every(id => details[id]?.status === "pass") ? "pass" : "fail";
    }
    const payload = { ...row, status, details, ...(!peers && status === "fail" ? { reason: "fixtures" } : {}) };
    return { ...payload, evidenceHash: Bun.SHA256.hash(JSON.stringify([commit, fixtureHash, payload]), "hex") };
  });
  return { schema: 1, commit, fixtureHash, receipts,
    failed: receipts.filter(row => row.status === "fail").length,
    pending: receipts.filter(row => row.pending.length > 0).length };
}

export function main(root: string, preload?: string) {
  const report = runMatrix(root, preload);
  console.log(JSON.stringify(report, null, 2));
  if (report.failed) process.exitCode = 1;
}

if (import.meta.main) main(join(repo, "tests/fixtures"));
