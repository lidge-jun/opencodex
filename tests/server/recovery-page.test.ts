import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { startServer } from "../../src/server";
import { mintSession } from "../../src/server/gui-session";
import { handleGuiOrRecoveryRequest } from "../../src/server/gui-static";
import { requireManagementAuth, type ManagementAuthState } from "../../src/server/management-auth";
import { handleRecoveryRequest } from "../../src/server/recovery-page";
import {
  RECOVERY_CLI_COMMANDS,
  RECOVERY_COPY,
  RECOVERY_ROLLBACK_SCOPE,
  resolveRecoveryLocale,
  type RecoveryLocale,
} from "../../src/server/recovery-page-copy";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ADMIN_TOKEN = "ocx_admin_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const tempDirs: string[] = [];
const liveServers: Server<unknown>[] = [];
const savedEnv = {
  OPENCODEX_HOME: process.env.OPENCODEX_HOME,
  OPENCODEX_GUI_DIST: process.env.OPENCODEX_GUI_DIST,
  OPENCODEX_ADMIN_AUTH_TOKEN: process.env.OPENCODEX_ADMIN_AUTH_TOKEN,
  OCX_SAFE_MODE: process.env.OCX_SAFE_MODE,
};

function restoreEnv(name: keyof typeof savedEnv): void {
  const original = savedEnv[name];
  if (original === undefined) delete process.env[name];
  else process.env[name] = original;
}

afterEach(async () => {
  for (const server of liveServers.splice(0)) {
    await server.stop(true);
  }
  for (const dir of tempDirs.splice(0)) {
    removeTreeWithRetry(dir);
  }
  restoreEnv("OPENCODEX_HOME");
  restoreEnv("OPENCODEX_GUI_DIST");
  restoreEnv("OPENCODEX_ADMIN_AUTH_TOKEN");
  restoreEnv("OCX_SAFE_MODE");
});

function makeAuthState(): Extract<ManagementAuthState, { available: true }> {
  return {
    available: true,
    token: ADMIN_TOKEN,
    source: "environment",
    sessions: new Map(),
    pairingGrants: new Map(),
  };
}

function loopbackConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    ...getDefaultConfig(),
    hostname: "127.0.0.1",
    port: 10100,
    ...overrides,
  };
}

function extractCspNonce(response: Response): string {
  const csp = response.headers.get("Content-Security-Policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("connect-src 'self'");
  const scriptMatch = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
  const styleMatch = /style-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
  expect(scriptMatch).not.toBeNull();
  expect(styleMatch).not.toBeNull();
  expect(scriptMatch![1]).toBe(styleMatch![1]);
  expect(scriptMatch![1]!.length).toBeGreaterThanOrEqual(20);
  return scriptMatch![1]!;
}

function assertZeroExternalUrls(html: string): void {
  expect(html).not.toMatch(/https?:\/\//i);
  expect(html).not.toMatch(/<link\b/i);
  expect(html).not.toMatch(/<script\b[^>]*\bsrc=/i);
  expect(html).not.toMatch(/<img\b/i);
  expect(html).not.toMatch(/@import/i);
  expect(html).not.toMatch(/\burl\s*\(/i);
}

function extractMeta(html: string, name: string): string | null {
  const match = new RegExp(`<meta name="${name}" content="([^"]+)">`).exec(html);
  return match?.[1] ?? null;
}

describe("recovery locale negotiation and copy catalog", () => {
  test("resolves all 12 repo locales from Accept-Language with q-value ordering and English fallback", () => {
    const cases: Array<[string | null | undefined, RecoveryLocale]> = [
      ["en-US,en;q=0.9", "en"],
      ["de-DE,de;q=0.9,en;q=0.8", "de"],
      ["fr-CA,fr;q=0.8", "fr"],
      ["ko-KR,ko;q=0.9,en-US;q=0.8", "ko"],
      ["zh-CN,zh;q=0.9", "zh"],
      ["zh-Hant-TW,zh-TW;q=0.9,zh;q=0.7", "zh-TW"],
      ["zh-HK;q=0.8,en;q=0.5", "zh-TW"],
      ["ru-RU,ru;q=0.9", "ru"],
      ["ja-JP,ja;q=0.9", "ja"],
      ["tr-TR,tr;q=0.9", "tr"],
      ["vi-VN,vi;q=0.9", "vi"],
      ["pt-BR,pt;q=0.9", "pt"],
      ["es-MX,es;q=0.9", "es"],
      ["en;q=0.4,ko;q=0.9", "ko"],
      ["ko;q=0,ja;q=0.7", "ja"],
      ["xx-ZZ,*;q=0.5", "en"],
      ["", "en"],
      [null, "en"],
      [undefined, "en"],
    ];
    for (const [header, expected] of cases) {
      expect(resolveRecoveryLocale(header)).toBe(expected);
    }
    const locales = Object.keys(RECOVERY_COPY) as RecoveryLocale[];
    expect(locales).toHaveLength(12);
    for (const locale of locales) {
      expect(RECOVERY_COPY[locale].title.length).toBeGreaterThan(0);
      expect(RECOVERY_COPY[locale].rollbackCredentialsWarning.length).toBeGreaterThan(0);
      expect(RECOVERY_COPY[locale].unlockHeading.length).toBeGreaterThan(0);
      expect(RECOVERY_COPY[locale].unlockTokenButton.length).toBeGreaterThan(0);
      expect(RECOVERY_COPY[locale].clientRestoreGuiSessionNotice.length).toBeGreaterThan(0);
      expect(RECOVERY_COPY[locale].subtitle).not.toMatch(/config\.json/i);
    }
  });
});

describe("standalone /recovery page security and isolation", () => {
  test("unauthenticated GET /recovery enforces remote read-only boundary and loopback-only credential-free unlock UI", async () => {
    const auth = makeAuthState();
    const config = loopbackConfig();
    const reqRemoteEn = new Request("http://127.0.0.1:10100/recovery", {
      headers: { Host: "127.0.0.1:10100", "Accept-Language": "en-US" },
    });
    const reqRemoteFr = new Request("http://127.0.0.1:10100/recovery", {
      headers: { Host: "127.0.0.1:10100", "Accept-Language": "fr-FR,fr;q=0.9", "X-Forwarded-For": "203.0.113.10" },
    });

    const res1 = await handleRecoveryRequest({
      req: reqRemoteEn, url: new URL(reqRemoteEn.url), ingress: "public", config, managementAuth: auth,
      peerIsLocal: false, safeMode: true, version: "2.100.0-test",
    });
    const res2 = await handleRecoveryRequest({
      req: reqRemoteFr, url: new URL(reqRemoteFr.url), ingress: "public", config, managementAuth: auth,
      peerIsLocal: true, safeMode: false, version: "2.100.0-test",
    });

    expect(res1!.status).toBe(200);
    expect(res2!.status).toBe(200);
    expect(res1!.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res1!.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res1!.headers.get("Cache-Control")).toBe("no-store");
    expect(res1!.headers.get("Vary")).toBe("Accept-Language");

    const nonce1 = extractCspNonce(res1!);
    const nonce2 = extractCspNonce(res2!);
    expect(nonce1).not.toBe(nonce2);

    const html1 = await res1!.text();
    const html2 = await res2!.text();
    assertZeroExternalUrls(html1);
    assertZeroExternalUrls(html2);

    expect(html1).toContain(`<style nonce="${nonce1}">`);
    expect(html2).toContain(`<style nonce="${nonce2}">`);
    expect(html1).toContain('<html lang="en">');
    expect(html2).toContain('<html lang="fr">');
    expect(html1).toContain("2.100.0-test");
    expect(html1).toContain(RECOVERY_COPY.en.modeSafe);
    expect(html2).toContain(RECOVERY_COPY.fr.modeNormal);
    expect(html1).toContain("<noscript>");
    for (const cmd of RECOVERY_CLI_COMMANDS) {
      expect(html1).toContain(cmd.replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
    }
    expect(html1).not.toContain("<op-id>");

    for (const html of [html1, html2]) {
      expect(html).not.toContain(ADMIN_TOKEN);
      expect(html).not.toContain("opencodex-recovery-token");
      expect(html).not.toContain("opencodex-recovery-csrf");
      expect(html).not.toMatch(/<button\b/i);
      expect(html).not.toMatch(/<form\b/i);
      expect(html).not.toMatch(/<input\b/i);
      expect(html).not.toMatch(/<script\b/i);
      expect(html).not.toMatch(/\/home\/|\/Users\/|C:\\|config\.json|ocx\.db/i);
    }

    const resLocal = await handleRecoveryRequest({
      req: reqRemoteEn, url: new URL(reqRemoteEn.url), ingress: "public", config, managementAuth: auth,
      peerIsLocal: true, safeMode: true, version: "2.100.0-test",
    });
    const nonceLocal = extractCspNonce(resLocal!);
    const htmlLocal = await resLocal!.text();
    assertZeroExternalUrls(htmlLocal);
    expect(htmlLocal).toContain(`<script nonce="${nonceLocal}">`);
    expect(htmlLocal).toContain('id="ocx-unlock-section"');
    expect(htmlLocal).toContain('id="btn-unlock-session"');
    expect(htmlLocal).toContain('id="ocx-unlock-token"');
    expect(htmlLocal).toContain('id="btn-unlock-token"');
    expect(htmlLocal).not.toContain(ADMIN_TOKEN);
    expect(extractMeta(htmlLocal, "opencodex-recovery-token")).toBeNull();
    expect(extractMeta(htmlLocal, "opencodex-recovery-csrf")).toBeNull();
    expect(htmlLocal).not.toContain('<meta name="opencodex-recovery-');
    expect(htmlLocal).not.toContain('id="btn-preview"');
    expect(htmlLocal).not.toContain('id="btn-restart"');
    expect(htmlLocal).not.toContain('id="btn-restore"');
    expect(htmlLocal).not.toContain('id="ocx-confirm"');

    const resWildcard = await handleRecoveryRequest({
      req: reqRemoteEn, url: new URL(reqRemoteEn.url), ingress: "public",
      config: loopbackConfig({ hostname: "0.0.0.0" }), managementAuth: auth,
      peerIsLocal: true, safeMode: true, version: "2.100.0-test",
    });
    const htmlWildcard = await resWildcard!.text();
    expect(htmlWildcard).not.toContain('id="btn-unlock-session"');
    expect(htmlWildcard).toContain('id="ocx-unlock-token"');
    expect(htmlWildcard).toContain('id="btn-unlock-token"');

    const crossOriginGet = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery", {
        headers: { Host: "127.0.0.1:10100", Origin: "https://evil.example" },
      }),
      url: new URL("http://127.0.0.1:10100/recovery"), ingress: "public", config, managementAuth: auth,
      peerIsLocal: true, safeMode: true,
    });
    const htmlCrossOrigin = await crossOriginGet!.text();
    expect(htmlCrossOrigin).not.toContain('id="ocx-unlock-section"');
    expect(htmlCrossOrigin).not.toMatch(/<script\b|<button\b|<input\b/i);
  });

  test("admin-token recovery session is isolated from managementAuth.sessions, cannot escalate to /api/* consent routes, and remembered-admin sessions are rejected", async () => {
    const auth = makeAuthState();
    const wildcardConfig = loopbackConfig({ hostname: "0.0.0.0" });

    const authedReq = new Request("http://127.0.0.1:10100/recovery", {
      headers: { Host: "127.0.0.1:10100", Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const authedRes = await handleRecoveryRequest({
      req: authedReq, url: new URL(authedReq.url), ingress: "public", config: wildcardConfig,
      managementAuth: auth, peerIsLocal: true, safeMode: true, version: "2.100.0-test",
    });
    expect(authedRes!.status).toBe(200);
    const nonce = extractCspNonce(authedRes!);
    const html = await authedRes!.text();
    assertZeroExternalUrls(html);

    expect(html).not.toContain(ADMIN_TOKEN);
    const recoveryToken = extractMeta(html, "opencodex-recovery-token")!;
    const csrfToken = extractMeta(html, "opencodex-recovery-csrf")!;
    expect(recoveryToken).toMatch(/^ocx_recovery_/);
    expect(extractMeta(html, "opencodex-recovery-scope")).toBe("recovery-only");
    expect(auth.sessions.size).toBe(0);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(RECOVERY_COPY.en.rollbackCredentialsWarning);
    expect(html).toContain('id="btn-preview"');
    expect(html).toContain('id="btn-restart"');
    expect(html).toContain(RECOVERY_COPY.en.clientRestoreGuiSessionNotice);
    expect(html).not.toContain('id="btn-load-clients"');
    expect(html).not.toContain('id="btn-restore-preview"');
    expect(html).not.toContain('id="btn-restore"');
    expect(html).not.toContain('id="ocx-restore-op"');

    const apiEscalationReq = new Request("http://127.0.0.1:10100/api/github/star", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:10100",
        Origin: "http://127.0.0.1:10100",
        "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
        "X-OpenCodex-CSRF-Token": csrfToken,
        Authorization: `Bearer ${recoveryToken}`,
      },
    });
    const apiRefusal = requireManagementAuth(apiEscalationReq, auth, wildcardConfig);
    expect(apiRefusal).not.toBeNull();
    expect(apiRefusal!.status).toBe(401);

    const remembered = mintSession("http://127.0.0.1:10100", "http://127.0.0.1:10100", "remembered-admin", auth, Date.now());
    const rememberedRecord = auth.sessions.get(remembered.token)!;
    rememberedRecord.persistentDigest = "a".repeat(64);
    const rememberedGet = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery", {
        headers: {
          Host: "127.0.0.1:10100",
          Authorization: `Bearer ${remembered.token}`,
          "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
        },
      }),
      url: new URL("http://127.0.0.1:10100/recovery"),
      ingress: "public", config: loopbackConfig(), managementAuth: auth, peerIsLocal: true, safeMode: true,
    });
    const rememberedHtml = await rememberedGet!.text();
    expect(extractMeta(rememberedHtml, "opencodex-recovery-token")).toBeNull();
    expect(extractMeta(rememberedHtml, "opencodex-recovery-csrf")).toBeNull();
    expect(rememberedHtml).not.toContain('id="btn-restart"');
    expect(rememberedHtml).not.toContain('id="btn-restore"');

    const rememberedUnlock = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery/unlock", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:10100",
          Origin: "http://127.0.0.1:10100",
          "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
          "X-OpenCodex-CSRF-Token": remembered.csrfToken,
          Authorization: `Bearer ${remembered.token}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      url: new URL("http://127.0.0.1:10100/recovery/unlock"),
      ingress: "public", config: loopbackConfig(), managementAuth: auth, peerIsLocal: true, safeMode: true,
    });
    expect(rememberedUnlock!.status).toBe(401);

    const rememberedPost = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery/action", {
        method: "POST",
        headers: {
          Host: "127.0.0.1:10100",
          Origin: "http://127.0.0.1:10100",
          "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
          "X-OpenCodex-CSRF-Token": remembered.csrfToken,
          Authorization: `Bearer ${remembered.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "restart", confirmed: true, credentialsExcludedAcknowledged: true }),
      }),
      url: new URL("http://127.0.0.1:10100/recovery/action"),
      ingress: "public", config: loopbackConfig(), managementAuth: auth, peerIsLocal: true, safeMode: true,
    });
    expect(rememberedPost!.status).toBe(401);

    const forwardedGet = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery", {
        headers: { Host: "127.0.0.1:10100", Authorization: `Bearer ${ADMIN_TOKEN}`, "X-Forwarded-For": "203.0.113.10" },
      }),
      url: new URL("http://127.0.0.1:10100/recovery"),
      ingress: "public", config: loopbackConfig(), managementAuth: auth, peerIsLocal: true, safeMode: true,
    });
    expect(await forwardedGet!.text()).not.toContain("opencodex-recovery-token");
  });

  test("rejects unauthenticated, cross-origin, remote, malformed-Host, missing-GUI-Origin, and missing-CSRF mutations with 401/403 without a credential oracle", async () => {
    const auth = makeAuthState();
    const config = loopbackConfig();
    const humanSession = mintSession("http://127.0.0.1:10100", "http://127.0.0.1:10100", "loopback", auth, Date.now());
    const humanGet = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery", {
        headers: {
          Host: "127.0.0.1:10100",
          Authorization: `Bearer ${humanSession.token}`,
          "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
        },
      }),
      url: new URL("http://127.0.0.1:10100/recovery"),
      ingress: "public", config, managementAuth: auth, peerIsLocal: true, safeMode: true,
    });
    const humanHtml = await humanGet!.text();
    expect(extractMeta(humanHtml, "opencodex-recovery-scope")).toBe("gui-session");
    expect(extractMeta(humanHtml, "opencodex-recovery-token")).toBe(humanSession.token);
    expect(humanHtml).toContain('id="btn-load-clients"');
    expect(humanHtml).toContain('id="btn-restore-preview"');
    expect(humanHtml).toContain('id="btn-restore"');
    expect(humanHtml).toContain('id="ocx-restore-op"');
    expect(humanHtml).toContain("/api/client-integrations/journal");
    expect(humanHtml).toContain("/api/client-integrations/restore/preview");
    expect(humanHtml).toContain("/api/client-integrations/restore");
    expect(humanHtml).toContain("/recovery/action");

    let restartCalls = 0;
    const post = (
      path: string,
      headers: Record<string, string>,
      body: unknown,
      extra: { peerIsLocal?: boolean; ingress?: "public" | "hub-management" } = {},
    ) => {
      const req = new Request(`http://127.0.0.1:10100${path}`, {
        method: "POST",
        headers: { Host: "127.0.0.1:10100", "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return handleRecoveryRequest({
        req, url: new URL(req.url), ingress: extra.ingress ?? "public", config, managementAuth: auth,
        peerIsLocal: extra.peerIsLocal ?? true, safeMode: true,
        requestRestart: () => {
          restartCalls += 1;
          return { accepted: true, alreadyDraining: false, activeTurnCount: 0, drainTimeoutMs: 60_000 };
        },
      });
    };

    const unauth = await post("/recovery/action", { Origin: "http://127.0.0.1:10100" }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(unauth!.status).toBe(401);

    const postOnRoot = await post("/recovery", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(postOnRoot!.status).toBe(405);
    expect(postOnRoot!.headers.get("Allow")).toBe("GET, HEAD");

    const remoteValid = await post("/recovery/action", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true }, { peerIsLocal: false });
    const remoteInvalid = await post("/recovery/action", {
      Authorization: "Bearer ocx_session_bogus",
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": "bogus",
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true }, { peerIsLocal: false });
    expect(remoteValid!.status).toBe(403);
    expect(remoteInvalid!.status).toBe(403);
    expect(await remoteValid!.json()).toEqual(await remoteInvalid!.json());

    const malformedHost = await post("/recovery/preview", {
      Host: "evil@127.0.0.1:10100",
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, {});
    expect(malformedHost!.status).toBe(403);
    expect((await malformedHost!.json()).code).toBe("recovery_loopback_required");

    const missingGuiOrigin = await post("/recovery/preview", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, {});
    expect(missingGuiOrigin!.status).toBe(403);
    expect((await missingGuiOrigin!.json()).code).toBe("recovery_origin_rejected");

    const crossOrigin = await post("/recovery/action", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "https://evil.example",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(crossOrigin!.status).toBe(403);
    expect((await crossOrigin!.json()).code).toBe("recovery_origin_rejected");

    const missingCsrf = await post("/recovery/action", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(missingCsrf!.status).toBe(403);
    expect((await missingCsrf!.json()).code).toBe("recovery_csrf_required");

    const adminNoCsrf = await post("/recovery/action", {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(adminNoCsrf!.status).toBe(403);
    expect((await adminNoCsrf!.json()).code).toBe("recovery_csrf_required");

    const preview = await post("/recovery/preview", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, {});
    expect(preview!.status).toBe(200);
    const previewBody = await preview!.json();
    expect(previewBody.rollback.credentialsRolledBack).toBe(false);
    expect(previewBody.rollback.restorableStores).toEqual([...RECOVERY_ROLLBACK_SCOPE.restorableStores]);
    expect(previewBody.rollback.excludedCredentials).toEqual([...RECOVERY_ROLLBACK_SCOPE.excludedCredentials]);

    const unconfirmed = await post("/recovery/action", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: false });
    expect(unconfirmed!.status).toBe(400);
    expect(restartCalls).toBe(0);

    process.env.OCX_SAFE_MODE = "1";
    const confirmed = await post("/recovery/action", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(confirmed!.status).toBe(202);
    expect((await confirmed!.json()).accepted).toBe(true);
    expect(restartCalls).toBe(1);
    expect(process.env.OCX_SAFE_MODE).toBeUndefined();

    const unlockGet = await handleRecoveryRequest({
      req: new Request("http://127.0.0.1:10100/recovery/unlock", { headers: { Host: "127.0.0.1:10100" } }),
      url: new URL("http://127.0.0.1:10100/recovery/unlock"),
      ingress: "public", config, managementAuth: auth, peerIsLocal: true, safeMode: true,
    });
    expect(unlockGet!.status).toBe(405);
    expect(unlockGet!.headers.get("Allow")).toBe("POST");

    const unlockRemoteValid = await post("/recovery/unlock", {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, {}, { peerIsLocal: false });
    const unlockRemoteInvalid = await post("/recovery/unlock", {
      Authorization: "Bearer bogus-token",
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, {}, { peerIsLocal: false });
    expect(unlockRemoteValid!.status).toBe(403);
    expect(unlockRemoteInvalid!.status).toBe(403);
    expect(await unlockRemoteValid!.json()).toEqual(await unlockRemoteInvalid!.json());

    const unlockCrossOrigin = await post("/recovery/unlock", {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      Origin: "https://evil.example",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, {});
    expect(unlockCrossOrigin!.status).toBe(403);

    const unlockGuiNoCsrf = await post("/recovery/unlock", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, {});
    expect(unlockGuiNoCsrf!.status).toBe(401);

    const unlockGuiWithCsrf = await post("/recovery/unlock", {
      Authorization: `Bearer ${humanSession.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": humanSession.csrfToken,
    }, {});
    expect(unlockGuiWithCsrf!.status).toBe(200);
    expect((await unlockGuiWithCsrf!.json()).scope).toBe("gui-session");

    const sessionsBefore = auth.sessions.size;
    const unlockAdmin = await post("/recovery/unlock", {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
    }, {});
    expect(unlockAdmin!.status).toBe(200);
    const unlockBody = await unlockAdmin!.json();
    expect(unlockBody.scope).toBe("recovery-only");
    expect(unlockBody.token).toMatch(/^ocx_recovery_/);
    expect(unlockBody.preview.rollback.credentialsRolledBack).toBe(false);
    expect(auth.sessions.size).toBe(sessionsBefore);

    const unlockedRestart = await post("/recovery/action", {
      Authorization: `Bearer ${unlockBody.token}`,
      Origin: "http://127.0.0.1:10100",
      "X-OpenCodex-GUI-Origin": "http://127.0.0.1:10100",
      "X-OpenCodex-CSRF-Token": unlockBody.csrfToken,
    }, { action: "restart", confirmed: true, credentialsExcludedAcknowledged: true });
    expect(unlockedRestart!.status).toBe(202);
    expect(restartCalls).toBe(2);
  });

  test("subpaths under /recovery/* never fall through to gui/dist SPA and double-encoded paths are not double-decoded", async () => {
    const guiDist = mkdtempSync(join(tmpdir(), "ocx-recovery-gui-present-"));
    tempDirs.push(guiDist);
    mkdirSync(guiDist, { recursive: true });
    writeFileSync(join(guiDist, "index.html"), "<!doctype html><html><head></head><body>spa</body></html>");

    const auth = makeAuthState();
    const config = loopbackConfig();
    for (const path of ["/recovery/preview/", "/recovery/action/", "/recovery/preview%2F", "/recovery/unknown"]) {
      const req = new Request(`http://127.0.0.1:10100${path}`, { headers: { Host: "127.0.0.1:10100" } });
      const res = await handleGuiOrRecoveryRequest({
        req, url: new URL(req.url), ingress: "public", config, policy: config, managementAuth: auth, guiDist,
      });
      expect(res).not.toBeNull();
      expect(res!.status).toBe(404);
      expect(auth.sessions.size).toBe(0);
    }

    const doubleEncoded = new Request("http://127.0.0.1:10100/recovery%252F", { headers: { Host: "127.0.0.1:10100" } });
    const doubleRes = await handleRecoveryRequest({
      req: doubleEncoded, url: new URL(doubleEncoded.url), ingress: "public", config, managementAuth: auth, peerIsLocal: true,
    });
    expect(doubleRes).toBeNull();
  });

  test("serves /recovery over live HTTP when gui/dist is deleted and config.json is truncated/corrupted, and rejects CORS preflight", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "ocx-recovery-corrupt-"));
    const deletedGuiDist = mkdtempSync(join(tmpdir(), "ocx-recovery-no-gui-"));
    tempDirs.push(homeDir, deletedGuiDist);
    rmSync(deletedGuiDist, { recursive: true, force: true });

    const secretSentinel = "fixture-provider-secret-never-leak-99999";
    writeFileSync(join(homeDir, "config.json"), `{"port": 10100, "providers": {"p": {"apiKey": "${secretSentinel}"`, "utf8");
    process.env.OPENCODEX_HOME = homeDir;
    process.env.OPENCODEX_GUI_DIST = deletedGuiDist;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;

    const deletedGuiReq = new Request("http://127.0.0.1:10100/", { headers: { Host: "127.0.0.1:10100" } });
    const missingGuiRoot = await handleGuiOrRecoveryRequest({
      req: deletedGuiReq, url: new URL(deletedGuiReq.url), ingress: "public",
      config: loopbackConfig(), policy: loopbackConfig(), managementAuth: makeAuthState(), guiDist: null,
    });
    expect((await missingGuiRoot!.json()).dashboard.available).toBe(false);

    const missingGuiRecoveryReq = new Request("http://127.0.0.1:10100/recovery", {
      headers: { Host: "127.0.0.1:10100", "Accept-Language": "de-DE,de;q=0.9" },
    });
    const missingGuiRecovery = await handleGuiOrRecoveryRequest({
      req: missingGuiRecoveryReq, url: new URL(missingGuiRecoveryReq.url), ingress: "public",
      config: loopbackConfig(), policy: loopbackConfig(), managementAuth: makeAuthState(), guiDist: null,
    });
    expect(missingGuiRecovery!.status).toBe(200);
    expect(await missingGuiRecovery!.text()).toContain('<html lang="de">');

    const server = startServer(0);
    liveServers.push(server);
    const origin = `http://127.0.0.1:${server.port}`;

    const preflight = await fetch(`${origin}/recovery/action`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:9999", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const unlockPreflight = await fetch(`${origin}/recovery/unlock`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:9999", "Access-Control-Request-Method": "POST" },
    });
    expect(unlockPreflight.status).toBe(403);
    expect(unlockPreflight.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const recUnauth = await fetch(`${origin}/recovery`, {
      headers: { "Accept-Language": "ja-JP,ja;q=0.9,en;q=0.5" },
    });
    expect(recUnauth.status).toBe(200);
    const nonceUnauth = extractCspNonce(recUnauth);
    const htmlUnauth = await recUnauth.text();
    assertZeroExternalUrls(htmlUnauth);
    expect(htmlUnauth).toContain('<html lang="ja">');
    expect(htmlUnauth).toContain(RECOVERY_COPY.ja.modeSafe);
    expect(htmlUnauth).toContain(`<style nonce="${nonceUnauth}">`);
    expect(htmlUnauth).toContain('id="ocx-unlock-section"');
    expect(htmlUnauth).toContain('id="btn-unlock-session"');
    expect(htmlUnauth).toContain('id="ocx-unlock-token"');
    expect(htmlUnauth).not.toContain(secretSentinel);
    expect(htmlUnauth).not.toContain(homeDir);
    expect(extractMeta(htmlUnauth, "opencodex-recovery-token")).toBeNull();
    expect(extractMeta(htmlUnauth, "opencodex-recovery-csrf")).toBeNull();
    expect(htmlUnauth).not.toContain('id="btn-restart"');
    expect(htmlUnauth).not.toContain('id="btn-restore"');

    const browserSessionRes = await fetch(`${origin}/opencodex-session`);
    expect(browserSessionRes.status).toBe(200);
    const browserSessionHtml = await browserSessionRes.text();
    const guiToken = extractMeta(browserSessionHtml, "opencodex-session-token")!;
    const guiCsrf = extractMeta(browserSessionHtml, "opencodex-session-csrf")!;
    expect(guiToken.length).toBeGreaterThan(10);
    expect(guiCsrf.length).toBeGreaterThan(10);

    const browserPreview = await fetch(`${origin}/recovery/preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${guiToken}`,
        Origin: origin,
        "X-OpenCodex-GUI-Origin": origin,
        "X-OpenCodex-CSRF-Token": guiCsrf,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(browserPreview.status).toBe(200);
    expect((await browserPreview.json()).safeMode).toBe(true);

    const browserJournal = await fetch(`${origin}/api/client-integrations/journal`, {
      headers: {
        Authorization: `Bearer ${guiToken}`,
        "X-OpenCodex-GUI-Origin": origin,
      },
    });
    expect(browserJournal.status).toBe(200);

    const encodedRes = await fetch(`${origin}/recovery%2F`);
    expect(encodedRes.status).toBe(200);
    expect(extractCspNonce(encodedRes)).not.toBe(nonceUnauth);

    const liveUnlock = await fetch(`${origin}/recovery/unlock`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        Origin: origin,
        "X-OpenCodex-GUI-Origin": origin,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(liveUnlock.status).toBe(200);
    const liveUnlockBody = await liveUnlock.json();
    const recoveryToken = liveUnlockBody.token as string;
    const csrfToken = liveUnlockBody.csrfToken as string;
    expect(liveUnlockBody.scope).toBe("recovery-only");
    expect(recoveryToken).toMatch(/^ocx_recovery_/);

    const recoveryJournalRefusal = await fetch(`${origin}/api/client-integrations/journal`, {
      headers: {
        Authorization: `Bearer ${recoveryToken}`,
        "X-OpenCodex-GUI-Origin": origin,
      },
    });
    expect(recoveryJournalRefusal.status).toBe(401);

    const livePreview = await fetch(`${origin}/recovery/preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${recoveryToken}`,
        Origin: origin,
        "X-OpenCodex-GUI-Origin": origin,
        "X-OpenCodex-CSRF-Token": csrfToken,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(livePreview.status).toBe(200);
    const livePreviewBody = await livePreview.json();
    expect(livePreviewBody.safeMode).toBe(true);
    expect(livePreviewBody.rollback.credentialsRolledBack).toBe(false);

    const liveCrossOrigin = await fetch(`${origin}/recovery/preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${recoveryToken}`,
        Origin: "https://attacker.example",
        "X-OpenCodex-GUI-Origin": origin,
        "X-OpenCodex-CSRF-Token": csrfToken,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(liveCrossOrigin.status).toBe(403);

    const liveRemoteForwarded = await fetch(`${origin}/recovery/preview`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${recoveryToken}`,
        Origin: origin,
        "X-OpenCodex-GUI-Origin": origin,
        "X-OpenCodex-CSRF-Token": csrfToken,
        "X-Forwarded-For": "203.0.113.55",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(liveRemoteForwarded.status).toBe(403);

    const methodNotAllowed = await fetch(`${origin}/recovery`, { method: "DELETE" });
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get("Allow")).toBe("GET, HEAD");
  });
});
