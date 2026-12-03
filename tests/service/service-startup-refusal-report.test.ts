import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import { getPidPath, getRuntimePortPath } from "../../src/config/process-state";
import { reportServiceServing, startupRefusalLoggedSince } from "../../src/service/health";

const roots: string[] = [];
function tempLog(initial = ""): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-refusal-log-"));
  roots.push(root);
  const path = join(root, "service.log");
  writeFileSync(path, initial);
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

test("only a refusal written after the offset is reported", () => {
  const path = tempLog(logged("endpoint-unverified"));
  const offset = Bun.file(path).size;
  expect(startupRefusalLoggedSince(path, offset)).toBeUndefined();
  appendFileSync(path, "2026-12-04T00:00:00.000Z opencodex starting\n");
  expect(startupRefusalLoggedSince(path, offset)).toBeUndefined();
  appendFileSync(path, logged("pid-probe-failed"));
  expect(startupRefusalLoggedSince(path, offset)).toBe(startupOwnershipRefusal("pid-probe-failed"));
  expect(startupRefusalLoggedSince(path, null)).toBeUndefined();
  expect(startupRefusalLoggedSince(join(path, "missing"), 0)).toBeUndefined();
});

test("a rotated log is read from its start", () => {
  const path = tempLog();
  writeFileSync(path, logged("pid-probe-failed"));
  expect(startupRefusalLoggedSince(path, 50 * 1024 * 1024)).toBe(startupOwnershipRefusal("pid-probe-failed"));
});

test("service repair names a refusal logged while it waited, and never an older one", async () => {
  const path = tempLog(logged("endpoint-unverified"));
  const errors: string[] = [];
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  const exitCode = process.exitCode;
  try {
    let probes = 0;
    await reportServiceServing("repaired", {
      port: 10100, hostname: "127.0.0.1", logPath: path, timeoutMs: 0, sleep: async () => {},
      // The manager restarts the service during the wait, and the restart is refused again.
      probe: async () => { if (probes++ === 0) appendFileSync(path, logged("pid-probe-failed")); return false; },
    });
    expect(errors.join("\n")).toContain(`Startup refused: ${startupOwnershipRefusal("pid-probe-failed")}`);
    expect(errors.join("\n")).not.toContain("endpoint-unverified");
    errors.length = 0;
    await reportServiceServing("repaired", {
      port: 10100, hostname: "127.0.0.1", logPath: path, timeoutMs: 0, sleep: async () => {}, probe: async () => false,
    });
    expect(errors.join("\n")).not.toContain("Startup refused");
    expect(errors.join("\n")).toContain("The manager registered the job");
  } finally {
    error.mockRestore();
    process.exitCode = exitCode;
  }
});
