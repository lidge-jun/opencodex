/**
 * Non-Worker storage cleanup-policy API cases (GET/PUT).
 * Worker-spawning cases live in one-test-per-file suites beside this one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  fetch,
  installPolicyApiHarness,
  startServer,
  stopPolicyServer,
  uninstallPolicyApiHarness,
  type PolicyApiHarness,
} from "../helpers/storage-policy-api";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

let harnessSetup: Promise<PolicyApiHarness>;
let activeServer: ReturnType<typeof startServer> | undefined;
let fixtureCleanup: Promise<void> | undefined;

beforeEach(() => {
  if (fixtureCleanup) throw new Error("The previous storage policy fixture is still stopping.");
  harnessSetup = installPolicyApiHarness("ocx-api-storage-policy");
  return harnessSetup;
}, SERVER_BUDGET_MS);

function startPolicyEndpoint(): URL {
  activeServer = startServer(0);
  return new URL("/api/storage/cleanup-policy", activeServer.url);
}

async function releaseFixture(): Promise<void> {
  if (activeServer) {
    await stopPolicyServer(activeServer);
    activeServer = undefined;
  }
  // A rejected setup restores its own homes.
  await harnessSetup.then(uninstallPolicyApiHarness, () => {});
}

afterEach(() => {
  fixtureCleanup ??= releaseFixture().then(() => { fixtureCleanup = undefined; });
  return fixtureCleanup;
}, SERVER_BUDGET_MS);

describe("storage cleanup policy API", () => {
  test("GET returns default-off policy without enabling", async () => {
    const endpoint = startPolicyEndpoint();
    const res = await fetch(endpoint);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.enabled).toBe(false);
    expect(body.mode).toBe("quarantine");
    expect(body.schedule).toBe("manual");
    expect(body.trigger.archivedBytesOver).toBeGreaterThan(0);
    expect(body.job.status).toBe("idle");
  }, SERVER_BUDGET_MS);

  test("PUT persists policy and never enables when enabled omitted", async () => {
    const endpoint = startPolicyEndpoint();
    const res = await fetch(endpoint, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        trigger: { archivedBytesOver: 1024 },
        target: { removeOldestPercent: 40 },
        schedule: "daily",
        mode: "quarantine",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.policy.enabled).toBe(false);
    expect(body.policy.trigger.archivedBytesOver).toBe(1024);
    expect(body.policy.target.removeOldestPercent).toBe(40);
    expect(body.policy.schedule).toBe("daily");

    const get = await fetch(endpoint);
    const again = await get.json();
    expect(again.enabled).toBe(false);
    expect(again.trigger.archivedBytesOver).toBe(1024);
  }, SERVER_BUDGET_MS);

  test("PUT rejects invalid target", async () => {
    const endpoint = startPolicyEndpoint();
    const res = await fetch(endpoint, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        target: { reduceToBytes: 1, removeOldestPercent: 10 },
      }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("target");
  }, SERVER_BUDGET_MS);
});
