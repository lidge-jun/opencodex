import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import { getPidPath, getRuntimePortPath } from "../../src/config/process-state";
import { markServiceLog, reportServiceServing, startupRefusalLoggedSince } from "../../src/service/health";

const roots: string[] = [];
function tempLog(initial?: string): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-refusal-log-"));
  roots.push(root);
  const path = join(root, "service.log");
  if (initial !== undefined) writeFileSync(path, initial);
  return path;
}
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

// Bun prints an uncaught startup error this way; the service manager appends it to service.log.
const logged = (reason: "pid-probe-failed" | "endpoint-unverified") => `error: ${startupOwnershipRefusal(reason)}\n      at recoverStartJournalAfterOwnerRecheck (start-owner-fence.ts:30:11)\n`;

test("a PID refusal names the reason and the files to remove; other refusals do not", () => {
  const pid = startupOwnershipRefusal("pid-probe-failed");
  expect(pid.startsWith("Proxy ownership is unverified; startup refused.")).toBe(true);
  expect(pid).toContain("cannot inspect");
  expect(pid).toContain(`delete ${getRuntimePortPath()} and ${getPidPath()}`);
  expect(pid.endsWith("(Check: pid-probe-failed)")).toBe(true);
  expect(startupOwnershipRefusal("pid-identity-unverified")).toContain(`delete ${getRuntimePortPath()}`);
  const endpoint = startupOwnershipRefusal("endpoint-unverified");
  expect(endpoint).not.toContain("delete");
  expect(endpoint.endsWith("(Check: endpoint-unverified)")).toBe(true);
  expect(startupOwnershipRefusal()).toBe("Proxy ownership is unverified; startup refused. PID record and recovery journal were preserved. Retry when the owner can be verified.");
  for (const reason of ["pid-probe-failed", "endpoint-unverified"] as const) expect(startupOwnershipRefusal(reason)).not.toContain("\n");
});

test("only a refusal written after the mark is reported", () => {
  const path = tempLog(logged("endpoint-unverified"));
  const mark = markServiceLog(path);
  expect(startupRefusalLoggedSince(mark)).toBeUndefined();
  appendFileSync(path, "2026-12-04T00:00:00.000Z opencodex starting\n");
  expect(startupRefusalLoggedSince(mark)).toBeUndefined();
  appendFileSync(path, logged("pid-probe-failed"));
  expect(startupRefusalLoggedSince(mark)).toBe(startupOwnershipRefusal("pid-probe-failed"));
  expect(startupRefusalLoggedSince(markServiceLog(join(path, "missing")))).toBeUndefined();
});

test("a log created, rotated or replaced after the mark is read from its start", () => {
  const missing = tempLog();
  const before = markServiceLog(missing);
  writeFileSync(missing, logged("pid-probe-failed"));
  expect(startupRefusalLoggedSince(before)).toBe(startupOwnershipRefusal("pid-probe-failed"));

  // Rotation keeps the inode and truncates it.
  const rotated = tempLog("x".repeat(4096));
  const mark = markServiceLog(rotated);
  truncateSync(rotated, 0);
  appendFileSync(rotated, logged("pid-probe-failed"));
  expect(startupRefusalLoggedSince(mark)).toBe(startupOwnershipRefusal("pid-probe-failed"));

  // A replacement file is a different inode.
  const replaced = tempLog(logged("endpoint-unverified"));
  const old = markServiceLog(replaced);
  rmSync(replaced);
  writeFileSync(replaced, "y".repeat(8192) + "\n" + logged("pid-probe-failed"));
  expect(startupRefusalLoggedSince(old)).toBe(startupOwnershipRefusal("pid-probe-failed"));
});

test("the service report quotes a refusal logged after the mark, and never an older one", async () => {
  const path = tempLog(logged("endpoint-unverified"));
  const errors: string[] = [];
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  const exitCode = process.exitCode;
  try {
    // The mark is taken before the manager acts; its first start is refused before the report begins.
    const logMark = markServiceLog(path);
    appendFileSync(path, logged("pid-probe-failed"));
    await reportServiceServing("repaired", {
      port: 10100, hostname: "127.0.0.1", logMark, timeoutMs: 0, sleep: async () => {}, probe: async () => false,
    });
    expect(errors.join("\n")).toContain(`Startup refused: ${startupOwnershipRefusal("pid-probe-failed")}`);
    expect(errors.join("\n")).not.toContain("endpoint-unverified");
    errors.length = 0;
    await reportServiceServing("repaired", {
      port: 10100, hostname: "127.0.0.1", logMark: markServiceLog(path), timeoutMs: 0, sleep: async () => {}, probe: async () => false,
    });
    expect(errors.join("\n")).not.toContain("Startup refused");
    expect(errors.join("\n")).toContain("The manager registered the job");
  } finally {
    error.mockRestore();
    // Bun keeps a non-zero exit code when it is reset to undefined.
    process.exitCode = exitCode ?? 0;
  }
});
