import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { armClaudeCodeBaseline, getConfigPath, getDefaultConfig, loadConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import { ManagementRequest as Request } from "../helpers/management-auth";
import type { OcxConfig } from "../../src/types";
import {
  admitWorkflowTurn,
  chargeWorkflowSends,
  resetWorkflowBudgetsForTest,
} from "../../src/lib/workflow-budget";

const config = { providers: [] } as unknown as OcxConfig;

beforeEach(() => {
  resetWorkflowBudgetsForTest();
});

async function call(path: string, init?: RequestInit): Promise<Response> {
  const url = new URL("http://localhost" + path);
  const response = await handleManagementAPI(new Request(url, init), url, config);
  if (!response) throw new Error("management API did not handle " + (init?.method ?? "GET") + " " + path);
  return response;
}

function seedChargedRoot(rootId: string, sends = 3): void {
  const decision = admitWorkflowTurn(rootId, "interactive");
  if (decision?.admitted !== true) throw new Error("failed to admit " + rootId);
  chargeWorkflowSends(rootId, sends);
}

describe("GET /api/workflow-budget", () => {
  test("?root= returns the snapshot for a root that was admitted and charged", async () => {
    seedChargedRoot("root-a", 3);

    const response = await call("/api/workflow-budget?root=root-a");
    expect(response.status).toBe(200);
    const body = await response.json() as {
      root: { rootId: string; sends: number } | null;
      events: unknown[];
    };
    expect(body.root).not.toBeNull();
    expect(body.root?.rootId).toBe("root-a");
    expect(body.root?.sends).toBe(3);
    expect(Array.isArray(body.events)).toBe(true);
  });

  test("an unknown root returns root: null rather than 404", async () => {
    const response = await call("/api/workflow-budget?root=never-seen");
    expect(response.status).toBe(200);
    const body = await response.json() as { root: unknown; events: unknown[] };
    expect(body.root).toBeNull();
    expect(body.events).toEqual([]);
  });
});

describe("POST /api/workflow-budget/clear", () => {
  test("a tracked root returns cleared: true and the before-snapshot, and a following GET shows sends at 0", async () => {
    seedChargedRoot("root-a", 4);

    const cleared = await call("/api/workflow-budget/clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: "root-a" }),
    });
    expect(cleared.status).toBe(200);
    const payload = await cleared.json() as {
      cleared: boolean;
      root: string;
      before: { sends: number };
    };
    expect(payload.cleared).toBe(true);
    expect(payload.root).toBe("root-a");
    expect(payload.before.sends).toBe(4);

    const after = await call("/api/workflow-budget?root=root-a");
    expect(after.status).toBe(200);
    const body = await after.json() as { root: { sends: number } | null };
    expect(body.root?.sends).toBe(0);
  });

  test("an untracked root is 404 unknown_root", async () => {
    const response = await call("/api/workflow-budget/clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: "never-seen" }),
    });
    expect(response.status).toBe(404);
    const body = await response.json() as { error: { code: string } };
    expect(body.error.code).toBe("unknown_root");
  });

  test("a missing or blank root is 400 invalid_root", async () => {
    const missing = await call("/api/workflow-budget/clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);
    expect((await missing.json() as { error: { code: string } }).error.code).toBe("invalid_root");

    const blank = await call("/api/workflow-budget/clear", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: "   " }),
    });
    expect(blank.status).toBe(400);
    expect((await blank.json() as { error: { code: string } }).error.code).toBe("invalid_root");
  });
});

test("a settings change the config file refuses answers 409 with the reason", async () => {
  const previousHome = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-budget-refusal-"));
  process.env.OPENCODEX_HOME = home;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), workflowBudget: { maxConcurrentChildren: 9, futureField: 1 } }));
    const live = loadConfig();
    armClaudeCodeBaseline(live);
    const put = async (): Promise<unknown[]> => {
      const url = new URL("http://localhost/api/workflow-budget/settings");
      const response = await handleManagementAPI(new Request(url, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ maxConcurrentChildren: 4 }),
      }), url, live);
      return [response?.status, ((await response?.json()) as { code?: string }).code];
    };
    const unreadable = readFileSync(getConfigPath(), "utf8");
    expect(await put()).toEqual([409, "CONFIG_UNREADABLE_BLOCK"]);
    expect(live.workflowBudget).toBeUndefined();
    expect(readFileSync(getConfigPath(), "utf8")).toBe(unreadable);
    // A handler that answers its own save errors passes this reason on as well.
    const at = "2026-01-02T03:04:05.000Z";
    writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), apiKeys: [{ id: "key-1", name: "ci", key: "ocx_datakey", createdAt: at,
      pendingRotation: { id: "rot", key: "ocx_next", createdAt: at, expiresAt: at, futureField: 1 } }] }));
    const keyed = loadConfig();
    armClaudeCodeBaseline(keyed);
    const rotate = new URL("http://localhost/api/keys/rotate");
    const refused = await handleManagementAPI(new Request(rotate, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "key-1" }),
    }), rotate, keyed);
    expect([refused?.status, ((await refused?.json()) as { code?: string }).code]).toEqual([409, "CONFIG_UNREADABLE_BLOCK"]);
    writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), protocols: { unrepresentable: "legacy", futureField: 1 } }));
    const surfaced = loadConfig();
    armClaudeCodeBaseline(surfaced);
    const protocols = new URL("http://localhost/api/protocols/settings");
    const patched = await handleManagementAPI(new Request(protocols, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ rollout: { managedMessagesNative: true } }),
    }), protocols, surfaced);
    expect([patched?.status, ((await patched?.json()) as { error?: string }).error]).toEqual([409, expect.stringContaining("ocx config unset protocols")]);
    // The rollback of that handler leaves nothing behind that a later save would take for an edit.
    surfaced.connectTimeoutMs = 1234;
    saveConfigPreservingClaudeCode(surfaced);
    writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), openaiProviderTierVersion: 3 }));
    expect(await put()).toEqual([409, "CONFIG_NEWER_VERSION"]);
  } finally {
    warn.mockRestore();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  }
});
