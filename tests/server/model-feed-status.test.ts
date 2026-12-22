import { describe, expect, test } from "bun:test";
import { handleModelFeedRoutes } from "../../src/server/management/model-feed-routes";
import { modelFeedStatus } from "../../src/model-feed/reader";

function context(config: Record<string, unknown>, path = "/api/model-feed/status") {
  const req = new Request(`http://127.0.0.1${path}`, { method: "GET" });
  return { req, url: new URL(req.url), config } as never;
}

describe("model feed status surfaces", () => {
  test("the pure status reports the default no-key state and the off state", () => {
    expect(modelFeedStatus({ enabled: true })).toMatchObject({ state: "no-key", revision: null, issuedAt: null, lastSuccessfulCheck: null });
    expect(modelFeedStatus({ enabled: false }).state).toBe("off");
  });

  test("management status is read-only and has no URL or path fields", async () => {
    const response = handleModelFeedRoutes(context({ modelFeed: { enabled: true } }));
    expect(response?.status).toBe(200);
    const body = await response!.json() as Record<string, unknown>;
    expect(body).toEqual({ ok: true, modelFeed: { state: "no-key", revision: null, issuedAt: null, ageMs: null, lastSuccessfulCheck: null, lastError: null, ignored: {} } });
    expect(JSON.stringify(body)).not.toMatch(/url|path|model row|payload/i);
  });
});
