/**
 * One Worker-spawning case per file so `bun test --isolate` reclaims the realm
 * between storage Worker uses on Windows (Bun 1.3.14 join race).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  fetch,
  installPolicyApiHarness,
  seedArchived,
  setStorageCleanupPolicyJobTestHooks,
  startServer,
  stopPolicyServer,
  uninstallPolicyApiHarness,
  waitForJobIdle,
  type PolicyApiHarness,
} from "../helpers/storage-policy-api";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

let harnessSetup: Promise<PolicyApiHarness>;
let activeServer: ReturnType<typeof startServer> | undefined;

beforeEach(() => {
  harnessSetup = installPolicyApiHarness("ocx-api-storage-policy-busy");
  return harnessSetup;
}, SERVER_BUDGET_MS);

afterEach(async () => {
  if (activeServer) {
    await stopPolicyServer(activeServer);
    activeServer = undefined;
  }
  // Setup rolls back on rejection. If it outlives its hook, join it before restoring the homes.
  await harnessSetup.then(uninstallPolicyApiHarness, () => {});
}, SERVER_BUDGET_MS);

test("POST run rejects when a job is already running", async () => {
  setStorageCleanupPolicyJobTestHooks({ blockMs: 800 });
  const harness = await harnessSetup;
  seedArchived(harness.isolatedCodexHome.path);
  activeServer = startServer(0);
  const serverUrl = activeServer.url;
  await fetch(new URL("/api/storage/cleanup-policy", serverUrl), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      trigger: { archivedBytesOver: 50 },
      target: { removeOldestPercent: 50 },
      schedule: "manual",
      mode: "quarantine",
    }),
  });

  const first = await fetch(new URL("/api/storage/cleanup-policy/run", serverUrl), {
    method: "POST",
  });
  expect(first.status).toBe(200);
  const firstBody = await first.json();
  expect(firstBody.started).toBe(true);

  const second = await fetch(new URL("/api/storage/cleanup-policy/run", serverUrl), {
    method: "POST",
  });
  expect(second.status).toBe(409);
  const secondBody = await second.json();
  expect(secondBody.error).toBe("already_running");
  expect(secondBody.started).toBe(false);

  await waitForJobIdle(serverUrl, firstBody.job.startedAt);
}, SERVER_BUDGET_MS);
