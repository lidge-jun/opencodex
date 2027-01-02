import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleClientCommand } from "../../src/cli/client-command";
import type { RouteToDeps } from "../../src/cli/route-to";
import { redactSecretArgs } from "../../src/cli/secret-args";
import { HubLinkDraftStore } from "../../src/hub/link-draft";
import { HUB_LINK_PREFIX } from "../../src/hub/link-parser";
import { hubRecoveryPathForHome } from "../../src/hub/recovery-file";
import { issueGuiSession } from "../../src/server/gui-session";
import { handleManagementAPI } from "../../src/server/management-api";
import { requireManagementAuth } from "../../src/server/management-auth";
import type { ManagementApiDeps } from "../../src/server/management/context";
import { ocxDbPathForHome } from "../../src/state/db/open";
import type { OcxConfig } from "../../src/types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(port = 10191): OcxConfig {
  return { port, hostname: "127.0.0.1", providers: {}, defaultProvider: "openai" } as unknown as OcxConfig;
}

function encodeLink(payload: unknown): string {
  return `${HUB_LINK_PREFIX}?data=${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hub management routes auth, CSRF, and zero-GET-mutation boundaries", () => {
  test("enforces dashboard session + CSRF on Hub routes and rejects GET mutations/deep-link imports with 405", async () => {
    const ocxHome = makeTempDir("ocx-hub-auth-");
    const config = makeConfig(10192);
    const origin = "http://127.0.0.1:10192";
    const authState = {
      available: true as const,
      token: "ocx_admin_" + "A".repeat(43),
      source: "environment" as const,
      sessions: new Map(),
      pairingGrants: new Map(),
    };
    const bootstrapReq = new Request(`${origin}/opencodex-session`, {
      method: "GET",
      headers: { Host: "127.0.0.1:10192", Origin: origin },
    });
    const session = issueGuiSession(bootstrapReq, config, authState)!;
    expect(session).not.toBeNull();

    const draftStore = new HubLinkDraftStore();
    const deps: ManagementApiDeps = { hub: { homeDir: ocxHome, draftStore } };

    async function callThroughGate(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
      const req = new Request(`${origin}${path}`, {
        method,
        headers: { Host: "127.0.0.1:10192", ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const denied = requireManagementAuth(req, authState, config);
      if (denied) return denied;
      const res = await handleManagementAPI(req, new URL(req.url), config, deps, "gui-session");
      return res ?? new Response("not found", { status: 404 });
    }

    // 1. Unauthenticated requests are refused with 401.
    expect((await callThroughGate("GET", "/api/hub/items", {})).status).toBe(401);
    expect((await callThroughGate("POST", "/api/hub/link/preview", {}, { link: "ocx://v1/import?data=e30" })).status).toBe(401);

    // 2. Dashboard session without CSRF or with wrong CSRF is refused on POST/DELETE.
    const sessionHeaders = {
      "x-opencodex-api-key": session.token,
      Origin: origin,
      "x-opencodex-gui-origin": origin,
      "content-type": "application/json",
    };
    expect((await callThroughGate("POST", "/api/hub/plan", sessionHeaders, {})).status).toBe(401);
    expect((await callThroughGate("POST", "/api/hub/link/preview", {
      ...sessionHeaders,
      "x-opencodex-csrf-token": "wrong-csrf-token",
    }, { link: "ocx://v1/import?data=e30" })).status).toBe(401);
    expect((await callThroughGate("DELETE", "/api/hub/link/draft", sessionHeaders)).status).toBe(401);

    // 3. Valid dashboard session + CSRF succeeds; preview makes 0 DB/file writes when ocx.db is absent.
    const csrfHeaders = { ...sessionHeaders, "x-opencodex-csrf-token": session.csrfToken };
    const validLink = encodeLink({
      schema: 1,
      items: [{ kind: "prompt", name: "rules", spec: { content: "Be strict." } }],
    });
    const previewRes = await callThroughGate("POST", "/api/hub/link/preview", csrfHeaders, { link: validLink });
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("cache-control")).toBe("no-store");
    expect(existsSync(ocxDbPathForHome(ocxHome))).toBe(false);

    // 4. ZERO GET endpoints mutate or accept deep-link import (all return 405).
    for (const badGet of [
      "/api/hub/plan",
      "/api/hub/apply",
      "/api/hub/import",
      `/api/hub/link/preview?link=${encodeURIComponent(validLink)}`,
      "/api/hub/link/confirm?fingerprint=abc",
      "/api/hub/link/draft",
    ]) {
      const res = await callThroughGate("GET", badGet, sessionHeaders);
      expect(res.status, badGet).toBe(405);
    }

    // 5. Restricted or missing principal is refused fail-closed with 403.
    const restrictedReq = new Request(`${origin}/api/hub/items`, {
      method: "GET",
      headers: { Host: "127.0.0.1:10192" },
    });
    const restrictedRes = await handleManagementAPI(
      restrictedReq,
      new URL(restrictedReq.url),
      config,
      deps,
      "local-read-capability",
    );
    expect(restrictedRes?.status).toBe(403);
    const missingPrincipalRes = await handleManagementAPI(
      restrictedReq,
      new URL(restrictedReq.url),
      config,
      deps,
      undefined,
    );
    expect(missingPrincipalRes?.status).toBe(403);
  });
});

describe("hub routes and CLI end-to-end lifecycle", () => {
  test("drives mcp/skill/prompt CRUD, plan/apply fingerprint guard, secret-free share, and deep-link import via CLI", async () => {
    const ocxHome = makeTempDir("ocx-hub-cli-home-");
    const clientHome = makeTempDir("ocx-hub-cli-client-");
    const config = makeConfig(10193);
    const origin = "http://127.0.0.1:10193";
    const draftStore = new HubLinkDraftStore();
    const apiDeps: ManagementApiDeps = {
      hub: { homeDir: ocxHome, clientHomeDir: clientHome, clientEnv: {}, draftStore },
    };

    // Plant a client file to verify 0-byte client diff on POST /api/hub/import.
    const cursorDir = join(clientHome, ".cursor");
    const cursorMcpPath = join(cursorDir, "mcp.json");
    mkdirSync(cursorDir, { recursive: true });
    const plantedSecret = "planted_cli_secret_fixture_778899";
    writeFileSync(cursorMcpPath, JSON.stringify({
      mcpServers: {
        linear: { command: "npx", args: ["-y", "linear-mcp"], env: { LINEAR_API_KEY: plantedSecret } },
      },
    }, null, 2));
    const cursorBeforeSha = createHash("sha256").update(readFileSync(cursorMcpPath)).digest("hex");

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const req = new Request(url, {
        method: init?.method ?? "GET",
        headers: { Host: url.host, ...(init?.body ? { "content-type": "application/json" } : {}) },
        body: init?.body,
      });
      const res = await handleManagementAPI(req, url, config, apiDeps, "admin-token");
      return res ?? new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;
    const cliDeps: RouteToDeps = { baseUrl: origin, findLiveProxy: async () => null, fetchImpl };

    const logs: string[] = [];
    const errs: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
    const errSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { errs.push(a.map(String).join(" ")); });
    const lastJson = () => JSON.parse(logs.at(-1)!) as Record<string, any>;

    try {
      // 1. Add MCP server with leading-dash --arg and secret via CLI; verify redacted output & secret-arg scrubbing.
      expect(redactSecretArgs(["--env", `GITHUB_TOKEN=${plantedSecret}`, "--header", "Authorization=Bearer_topsecret"])).toEqual([
        "--env", "<redacted>", "--header", "<redacted>",
      ]);
      expect(await handleClientCommand([
        "mcp", "add", "github", "--command", "npx", "--arg", "-y", "--arg", "--stdio", "--arg", "gh-mcp",
        "--env", `GITHUB_TOKEN=${plantedSecret}`, "--json",
      ], cliDeps)).toBe(0);
      const added = lastJson();
      expect(added.imported).toHaveLength(1);
      expect(added.imported[0].redactedSpec.args).toEqual(["-y", "--stdio", "gh-mcp"]);
      expect(added.imported[0].secretEnvKeys).toEqual(["GITHUB_TOKEN"]);
      expect(JSON.stringify(added)).not.toContain(plantedSecret);

      // 2. List & show redact secrets to names-only.
      expect(await handleClientCommand(["mcp", "list", "--json"], cliDeps)).toBe(0);
      expect(lastJson().items).toHaveLength(1);
      expect(JSON.stringify(lastJson())).not.toContain(plantedSecret);

      expect(await handleClientCommand(["mcp", "show", "github", "--json"], cliDeps)).toBe(0);
      const shown = lastJson();
      expect(shown.name).toBe("github");
      expect(shown.secretEnvKeys).toEqual(["GITHUB_TOKEN"]);
      expect(JSON.stringify(shown)).not.toContain(plantedSecret);

      // 3. Direct apply with wrong planFingerprint is refused with 409.
      const badApply = await fetchImpl(`${origin}/api/hub/apply`, {
        method: "POST",
        body: JSON.stringify({ itemIds: [shown.id], desiredEnabled: true, planFingerprint: "f".repeat(64) }),
      });
      expect(badApply.status).toBe(409);

      // 4. Toggle on via CLI (plan -> apply with exact fingerprint), verify recovery file synced & delete blocked while on.
      expect(await handleClientCommand(["mcp", "on", "github", "--client", "codex", "--json"], cliDeps)).toBe(0);
      expect(lastJson().ok).toBe(true);
      expect(existsSync(hubRecoveryPathForHome(ocxHome))).toBe(true);

      // Remove while enabled/applied is blocked (409 -> exit 5 or 1).
      expect(await handleClientCommand(["mcp", "remove", "github", "--json"], cliDeps)).not.toBe(0);

      // 5. Share generates secret-free ocx://v1/import link with 0 planted secrets.
      expect(await handleClientCommand(["share", "github", "--json"], cliDeps)).toBe(0);
      const shared = lastJson();
      expect(shared.link.startsWith(`${HUB_LINK_PREFIX}?data=`)).toBe(true);
      expect(shared.strippedSecretCount).toBe(1);
      expect(shared.link).not.toContain(plantedSecret);
      expect(JSON.stringify(shared)).not.toContain(plantedSecret);

      // 6. Toggle off then remove succeeds cleanly.
      expect(await handleClientCommand(["mcp", "off", "github", "--client", "codex", "--json"], cliDeps)).toBe(0);
      expect(await handleClientCommand(["mcp", "remove", "github", "--json"], cliDeps)).toBe(0);
      expect(lastJson().deleted).toBe(true);

      // 7. Import link --dry-run makes 0 DB writes and frees single-slot draft; live import persists desired=off.
      expect(await handleClientCommand(["import", shared.link, "--dry-run", "--json"], cliDeps)).toBe(0);
      expect(lastJson().dryRun).toBe(true);
      expect(draftStore.getActiveDraft()).toBeNull();

      expect(await handleClientCommand(["mcp", "list", "--json"], cliDeps)).toBe(0);
      expect(lastJson().items).toHaveLength(0);

      expect(await handleClientCommand(["import", shared.link, "--json"], cliDeps)).toBe(0);
      const importedLink = lastJson();
      expect(importedLink.desiredDefault).toBe("off");
      expect(importedLink.imported).toHaveLength(1);
      expect(importedLink.imported[0].enabled).toBe(false);

      // 8. Skill & prompt CLI flows.
      expect(await handleClientCommand(["skill", "add", "reviewer", "--content", "# Reviewer", "--json"], cliDeps)).toBe(0);
      expect(await handleClientCommand(["prompt", "add", "style", "--content", "# Style", "--json"], cliDeps)).toBe(0);
      expect(await handleClientCommand(["skill", "list", "--json"], cliDeps)).toBe(0);
      expect(lastJson().items.map((i: { name: string }) => i.name)).toEqual(["reviewer"]);
      expect(await handleClientCommand(["prompt", "list", "--json"], cliDeps)).toBe(0);
      expect(lastJson().items.map((i: { name: string }) => i.name)).toEqual(["style"]);

      // 9. Client discovery import via POST /api/hub/import rejects arbitrary sources/clientHomeDir
      //    and discovers only server-owned client paths with 0-byte client file diff.
      const badSourceRes = await fetchImpl(`${origin}/api/hub/import`, {
        method: "POST",
        body: JSON.stringify({ dryRun: true, sources: [{ clientId: "x", format: "prompt-file", path: cursorMcpPath }] }),
      });
      expect(badSourceRes.status).toBe(400);
      const badHomeRes = await fetchImpl(`${origin}/api/hub/import`, {
        method: "POST",
        body: JSON.stringify({ dryRun: true, clientHomeDir: clientHome }),
      });
      expect(badHomeRes.status).toBe(400);
      const badClientRes = await fetchImpl(`${origin}/api/hub/import`, {
        method: "POST",
        body: JSON.stringify({ dryRun: true, clientIds: ["../../etc"] }),
      });
      expect(badClientRes.status).toBe(400);
      const badPlanInputsRes = await fetchImpl(`${origin}/api/hub/plan`, {
        method: "POST",
        body: JSON.stringify({ inputs: [], targetPath: "/etc/passwd" }),
      });
      expect(badPlanInputsRes.status).toBe(400);
      const badApplyInputsRes = await fetchImpl(`${origin}/api/hub/apply`, {
        method: "POST",
        body: JSON.stringify({ planFingerprint: "a".repeat(64), inputs: [] }),
      });
      expect(badApplyInputsRes.status).toBe(400);

      const importRes = await fetchImpl(`${origin}/api/hub/import`, {
        method: "POST",
        body: JSON.stringify({ clientIds: ["cursor"] }),
      });
      expect(importRes.status).toBe(200);
      const importBody = await importRes.json() as Record<string, any>;
      expect(importBody.imported).toHaveLength(1);
      expect(JSON.stringify(importBody)).not.toContain(plantedSecret);
      expect(createHash("sha256").update(readFileSync(cursorMcpPath)).digest("hex")).toBe(cursorBeforeSha);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
