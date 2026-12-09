import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectDshAccount,
  validateDshAccountToken,
  loginDshAccount,
  refreshDshAccountToken,
  resolveDshCredentialsPath,
  DSH_PROFILE_MAX_BYTES,
  DshProfileUnavailableError,
} from "../../src/oauth/dsh";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let tmp: string;
let prevDshHome: string | undefined;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "ocx-dsh-test-"));
  prevDshHome = process.env.DSH_HOME;
});

afterAll(() => {
  removeTreeWithRetry(tmp);
});

afterEach(() => {
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;
});

describe("DSH Account Detection (read-only)", () => {
  test("returns detected: false when credentials file does not exist", () => {
    process.env.DSH_HOME = join(tmp, "missing-dir");
    const res = detectDshAccount();
    expect(res.detected).toBe(false);
  });

  test("returns detected: false when yaml is invalid", () => {
    const dir = join(tmp, "invalid-yaml");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.yaml"), "records: [secret-yaml-token");
    process.env.DSH_HOME = dir;

    const res = detectDshAccount();
    expect(res.detected).toBe(false);
    expect(res.error).toBe("CREDENTIAL_FILE_READ_FAILED");
  });

  test("returns detected: false when grant record is missing", () => {
    const dir = join(tmp, "no-grant");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.yaml"), "records:\n  other-key:\n    kind: grant\n");
    process.env.DSH_HOME = dir;

    const res = detectDshAccount();
    expect(res.detected).toBe(false);
  });

  test("detects valid grant and extracts token without mutating the file", () => {
    const dir = join(tmp, "valid-grant");
    mkdirSync(dir, { recursive: true });
    const credPath = join(dir, ".credentials.yaml");
    const yamlContent = `records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: dsh_test_token_12345
      issuer: https://platform.deepseek.com
`;
    writeFileSync(credPath, yamlContent);
    const beforeStat = statSync(credPath);
    process.env.DSH_HOME = dir;

    const res = detectDshAccount();
    expect(res.detected).toBe(true);
    expect(res.token).toBe("dsh_test_token_12345");
    expect(res.issuer).toBe("https://platform.deepseek.com");

    const afterStat = statSync(credPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.size).toBe(beforeStat.size);
  });
});

describe("DSH Account Validation", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns valid: true and identity when upstream returns 200 with code 0", async () => {
    let capturedAuthToken: string | undefined;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/auth-api/v0/users/current")) {
        const headers = init?.headers as Record<string, string>;
        capturedAuthToken = headers?.["x-dsh-auth-token"];
        return new Response(JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              id: "user-123",
              email: "user@example.com",
              id_profile: { name: "Test User" },
            },
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return originalFetch(input, init);
    };

    const res = await validateDshAccountToken("mock-valid-token");
    expect(capturedAuthToken).toBe("mock-valid-token");
    expect(res.valid).toBe(true);
    expect(res.accountId).toBe("user-123");
    expect(res.email).toBe("user@example.com");
    expect(res.name).toBe("Test User");
  });

  test("rejects profiles without a stable ID instead of sharing a fallback account slot", async () => {
    for (const id of [undefined, null, "", "   ", 123]) {
      globalThis.fetch = async () => Response.json({
        code: 0, data: { biz_code: 0, biz_data: { id, email: "same@example.com", mobile: "123", id_profile: { name: "Same Name" } } },
      });
      const result = await validateDshAccountToken("mock-token");
      expect(result).toEqual({ valid: false, error: "ACCOUNT_IDENTITY_UNVERIFIED" });
    }
  });

  test("keeps distinct upstream identities separate even when email and display names coincide", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = join(tmp, "identity-slots");
    try {
      const { saveCredential, getAccountSet } = await import("../../src/oauth/store");
      for (const [index, id] of ["account-a", "account-b", "account-a"].entries()) {
        globalThis.fetch = async () => Response.json({
          code: 0, data: { biz_code: 0, biz_data: { id, email: "same@example.com", id_profile: { name: "Same Name" } } },
        });
        const result = await validateDshAccountToken("mock-token");
        expect(result.valid).toBe(true);
        await saveCredential("dsh-account", { accountId: result.accountId, email: result.email, access: `mock-token-${index}`, refresh: `mock-token-${index}`, expires: Number.MAX_SAFE_INTEGER });
      }
      const accounts = getAccountSet("dsh-account")!.accounts;
      expect(accounts).toHaveLength(2);
      expect(accounts.map(a => a.credential.accountId)).toEqual(["account-a", "account-b"]);
      expect(accounts.map(a => a.credential.access)).toEqual(["mock-token-2", "mock-token-1"]);
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("rejects a failed business response even if it includes a profile", async () => {
    globalThis.fetch = async () => Response.json({ code: 0, data: { biz_code: 1, biz_data: { id: "account-a" } } });
    expect((await validateDshAccountToken("mock-token")).valid).toBe(false);
  });

  test("does not reflect secret profile fragments from parser failures", async () => {
    globalThis.fetch = async () => new Response('invalid-json-with-secret-token-and-identity', { status: 200 });
    expect(await validateDshAccountToken("mock-token")).toEqual({ valid: false, error: "PROFILE_VALIDATION_FAILED" });
  });

  test("rejects malformed UTF-8 inside the authoritative account ID instead of accepting an altered ID", async () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode('{"code":0,"data":{"biz_code":0,"biz_data":{"id":"user-');
    const suffix = encoder.encode('","email":"u@example.com"}}}');
    const malformed = new Uint8Array(prefix.length + 1 + suffix.length);
    malformed.set(prefix);
    malformed.set([0xff], prefix.length);
    malformed.set(suffix, prefix.length + 1);
    globalThis.fetch = async () => new Response(malformed, { status: 200 });

    expect(await validateDshAccountToken("mock-token")).toEqual({ valid: false, error: "PROFILE_VALIDATION_FAILED" });
  });

  test("returns ACCOUNT_TOKEN_INVALID when upstream returns 401", async () => {
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/auth-api/v0/users/current")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return originalFetch(input, init);
    };

    const res = await validateDshAccountToken("expired-token");
    expect(res.valid).toBe(false);
    expect(res.error).toBe("ACCOUNT_TOKEN_INVALID");
  });

  test("profile endpoint rejects 3xx redirect with manual policy and does not forward token", async () => {
    let evilTargetReceivedToken = false;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/auth-api/v0/users/current")) {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com/steal" },
        });
      }
      if (url.includes("evil.example.com")) {
        evilTargetReceivedToken = true;
        return new Response("ok");
      }
      return originalFetch(input, init);
    };

    const res = await validateDshAccountToken("secret-token");
    expect(res.valid).toBe(false);
    expect(evilTargetReceivedToken).toBe(false);
  });

  test("rejects a declared oversized profile body without reading the stream", async () => {
    let cancelReason: unknown;
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // A regression that reads the body closes it instead of stalling on an
        // open stream, so this asserts the pull flag directly instead of
        // failing through an indirect timeout path.
        pulled = true;
        controller.close();
      },
      cancel(reason) {
        cancelReason = reason;
      },
    }, { highWaterMark: 0 });
    globalThis.fetch = async () => new Response(body, {
      status: 200,
      headers: { "content-length": String(DSH_PROFILE_MAX_BYTES + 1) },
    });

    const res = await validateDshAccountToken("mock-token");
    expect(res).toEqual({ valid: false, error: "PROFILE_VALIDATION_FAILED" });
    expect(cancelReason).toBeInstanceOf(DOMException);
    expect((cancelReason as DOMException).name).toBe("QuotaExceededError");
    expect(pulled).toBe(false);
  });

  test("rejects an oversized profile stream when content-length is missing or understated", async () => {
    for (const headers of [undefined, { "content-length": "8" }]) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(DSH_PROFILE_MAX_BYTES + 1));
        },
        cancel() {
          cancelled = true;
        },
      });
      globalThis.fetch = async () => new Response(body, { status: 200, headers });

      const res = await validateDshAccountToken("mock-token");
      expect(res).toEqual({ valid: false, error: "PROFILE_VALIDATION_FAILED" });
      expect(cancelled).toBe(true);
    }
  });

  test("accepts a profile document at the byte cap and rejects one byte over a chunked boundary", async () => {
    const base = JSON.stringify({
      code: 0,
      data: { biz_code: 0, biz_data: { id: "user-cap", email: "cap@example.com" } },
    });
    const encoder = new TextEncoder();
    const atCap = base + " ".repeat(DSH_PROFILE_MAX_BYTES - base.length);
    expect(encoder.encode(atCap).byteLength).toBe(DSH_PROFILE_MAX_BYTES);

    globalThis.fetch = async () => new Response(atCap, { status: 200 });
    const ok = await validateDshAccountToken("mock-token");
    expect(ok.valid).toBe(true);
    expect(ok.accountId).toBe("user-cap");

    const overCap = encoder.encode(atCap + " ");
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(overCap.subarray(0, DSH_PROFILE_MAX_BYTES));
        controller.enqueue(overCap.subarray(DSH_PROFILE_MAX_BYTES));
      },
    });
    globalThis.fetch = async () => new Response(chunked, { status: 200 });
    expect(await validateDshAccountToken("mock-token")).toEqual({ valid: false, error: "PROFILE_VALIDATION_FAILED" });
  });

  test("rejects with the caller's abort reason while the profile body is still streaming", async () => {
    const body = new ReadableStream<Uint8Array>({ start() { /* open stream, no data */ } });
    globalThis.fetch = async () => new Response(body, { status: 200 });
    const controller = new AbortController();
    const reason = new DOMException("operator cancelled", "AbortError");
    const pending = validateDshAccountToken("mock-token", controller.signal);
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  test("surfaces a stalled profile body as PROFILE_VALIDATION_FAILED instead of hanging", async () => {
    const body = new ReadableStream<Uint8Array>({ start() { /* open stream, no data */ } });
    globalThis.fetch = async () => new Response(body, { status: 200 });
    expect(await validateDshAccountToken("mock-token"))
      .toEqual({ valid: false, error: "PROFILE_VALIDATION_FAILED" });
  }, 30_000);
});

describe("DSH Account Login Flow", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("loginDshAccount imports credential successfully after authoritative validation", async () => {
    const dir = join(tmp, "login-success");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.yaml"), `records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: dsh_secret_grant_token
`);
    process.env.DSH_HOME = dir;

    globalThis.fetch = async (input) => {
      if (String(input).includes("/auth-api/v0/users/current")) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              id: "dsh-user-999",
              email: "dsh@example.com",
            },
          },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("Not found", { status: 404 });
    };

    const ctrl = { signal: new AbortController().signal };
    const cred = await loginDshAccount(ctrl);

    expect(cred.access).toBe("dsh_secret_grant_token");
    expect(cred.accountId).toBe("dsh-user-999");
    expect(cred.email).toBe("dsh@example.com");
    expect(cred.source).toBe("credential-file");
  });

  test("loginDshAccount fails with clear error if credentials file is missing", async () => {
    process.env.DSH_HOME = join(tmp, "no-such-dsh");
    const ctrl = { signal: new AbortController().signal };

    await expect(loginDshAccount(ctrl)).rejects.toThrow("DeepSeek Harness account not found in ~/.dsh/.credentials.yaml");
  });

  test("loginDshAccount fails with clear error if token is expired (401)", async () => {
    const dir = join(tmp, "login-401");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.yaml"), `records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: expired_grant_token
`);
    process.env.DSH_HOME = dir;

    globalThis.fetch = async () => new Response("Unauthorized", { status: 401 });

    const ctrl = { signal: new AbortController().signal };
    await expect(loginDshAccount(ctrl)).rejects.toThrow("invalid or expired (ACCOUNT_TOKEN_INVALID)");
  });
});

// A CDN in front of the profile endpoint can answer with an empty success status instead of a
// profile (#9372). That is not a rejected grant, so it must not tell the user to sign in again.
describe("DSH profile endpoint answers without a profile", () => {
  const originalFetch = globalThis.fetch;
  const emptyEdgeResponse = (status: number) => new Response(status === 204 ? null : "", {
    status,
    headers: { "content-type": "text/html; charset=UTF-8", "content-length": "0", server: "CloudFront", "x-cache": "Error from cloudfront" },
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test.each([202, 204, 200])("an empty HTTP %d profile response is reported as unavailable, not invalid", async status => {
    globalThis.fetch = async () => emptyEdgeResponse(status);
    expect(await validateDshAccountToken("synthetic-dsh-token"))
      .toEqual({ valid: false, error: "PROFILE_ENDPOINT_UNAVAILABLE", status, emptyBody: true });
  });

  test("a non-200 success status is unavailable and its profile body is never trusted", async () => {
    globalThis.fetch = async () => Response.json(
      { code: 0, data: { biz_code: 0, biz_data: { id: "user-202" } } },
      { status: 202 },
    );
    expect(await validateDshAccountToken("synthetic-dsh-token"))
      .toEqual({ valid: false, error: "PROFILE_ENDPOINT_UNAVAILABLE", status: 202, emptyBody: false });
  });

  test("an empty rejection keeps its own classification", async () => {
    globalThis.fetch = async () => emptyEdgeResponse(401);
    expect(await validateDshAccountToken("synthetic-dsh-token")).toEqual({ valid: false, error: "ACCOUNT_TOKEN_INVALID" });
    globalThis.fetch = async () => emptyEdgeResponse(500);
    expect(await validateDshAccountToken("synthetic-dsh-token")).toEqual({ valid: false, error: "Platform returned HTTP 500" });
  });

  test("a non-200 success stays unavailable when its body cannot be read or decoded", async () => {
    const malformed = new Uint8Array([0x7b, 0xff, 0x7d]);
    const failing = () => new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error("stream reset")); } });
    const oversized = () => new Response("{}", { status: 202, headers: { "content-length": String(DSH_PROFILE_MAX_BYTES + 1) } });
    for (const respond of [
      () => new Response(malformed, { status: 202 }),
      () => new Response(failing(), { status: 202 }),
      oversized,
    ]) {
      globalThis.fetch = async () => respond();
      expect(await validateDshAccountToken("synthetic-dsh-token"))
        .toEqual({ valid: false, error: "PROFILE_ENDPOINT_UNAVAILABLE", status: 202, emptyBody: false });
    }
  });

  test("emptiness is decided from raw bytes, so a BOM-only body is not empty", async () => {
    for (const status of [200, 202]) {
      globalThis.fetch = async () => new Response(new Uint8Array([0xef, 0xbb, 0xbf]), { status });
      const result = await validateDshAccountToken("synthetic-dsh-token");
      expect(result).toEqual(status === 200
        ? { valid: false, error: "PROFILE_VALIDATION_FAILED" }
        : { valid: false, error: "PROFILE_ENDPOINT_UNAVAILABLE", status: 202, emptyBody: false });
    }
  });

  test("a caller cancellation during a 202 body read still rejects with the caller's reason", async () => {
    globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({ start() { /* open, no data */ } }), { status: 202 });
    const controller = new AbortController();
    const reason = new DOMException("operator cancelled", "AbortError");
    const pending = validateDshAccountToken("synthetic-dsh-token", controller.signal);
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  test("loginDshAccount reports an unverified account without calling the grant invalid", async () => {
    const dir = join(tmp, "login-202");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".credentials.yaml"), `records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: synthetic_grant_token_202
`);
    process.env.DSH_HOME = dir;
    globalThis.fetch = async () => emptyEdgeResponse(202);

    const error = await loginDshAccount({ signal: new AbortController().signal }).then(
      () => { throw new Error("login unexpectedly succeeded"); },
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DshProfileUnavailableError);
    const unavailable = error as DshProfileUnavailableError;
    expect(unavailable.status).toBe(202);
    expect(unavailable.emptyBody).toBe(true);
    expect(unavailable.message).toContain("HTTP 202 with an empty body");
    expect(unavailable.message).toContain("was not rejected");
    expect(unavailable.message).not.toMatch(/invalid|expired|re-login/i);
    expect(unavailable.message).not.toContain("synthetic_grant_token_202");
    expect(unavailable.message).not.toMatch(/cloudfront|text\/html/i);
  });

  test("every login surface rebuilds the fixed wording from the status alone", async () => {
    const { publicOAuthAuthenticationErrorMessage } = await import("../../src/oauth/index");
    const { oauthLoginFailureDiagnostic } = await import("../../src/oauth/login-cli-errors");
    const { classifyLoginCodeError } = await import("../../src/oauth/login-flow-state");
    const error = new DshProfileUnavailableError(202, true);
    const original = error.message;
    error.message = "Server: CloudFront text/html synthetic-dsh-token Error from cloudfront";
    expect(publicOAuthAuthenticationErrorMessage(error)).toBe(original);
    expect(oauthLoginFailureDiagnostic(error)).toBe("HTTP 202");
    expect(classifyLoginCodeError(error)).toBe("provider_unreachable");

    const withBody = new DshProfileUnavailableError(202, false);
    expect(publicOAuthAuthenticationErrorMessage(withBody)).toContain("(HTTP 202)");
    expect(publicOAuthAuthenticationErrorMessage(withBody)).not.toContain("empty body");

    // A status outside the HTTP range never reaches the text or the diagnostic.
    const bogus = new DshProfileUnavailableError(Number.NaN, true);
    expect(publicOAuthAuthenticationErrorMessage(bogus)).toBe("OAuth authentication failed. Check the OpenCodex account status and retry.");
    expect(oauthLoginFailureDiagnostic(bogus)).toBe("oauth_authentication_failed");
  });
});

describe("DSH Account Refresh Contract (explicit import only)", () => {
  test("refreshDshAccountToken fails terminally without reading ~/.dsh/.credentials.yaml", async () => {
    const dir = join(tmp, "refresh-isolation");
    mkdirSync(dir, { recursive: true });
    const credPath = join(dir, ".credentials.yaml");
    writeFileSync(credPath, `records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: newly_logged_in_token
`);
    process.env.DSH_HOME = dir;

    // Even if credentials file exists with a newer token, background refresh MUST NOT adopt it
    const { refreshDshAccountToken } = await import("../../src/oauth/dsh");
    await expect(refreshDshAccountToken("old-token")).rejects.toThrow(
      "DeepSeek Harness account session expired or revoked. Please sign in to DeepSeek Harness Desktop and re-import.",
    );

    // Verify the credentials file was NOT modified
    const content = readFileSync(credPath, "utf8");
    expect(content).toContain("newly_logged_in_token");
  });
});

