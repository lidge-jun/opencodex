import { describe, expect, test } from "bun:test";
import { AnthropicTokenError } from "../../src/oauth/anthropic";
import { ChatGptTokenError } from "../../src/oauth/chatgpt";
import { classifyExchangeFailure, CredentialNotSentError, OAuthTokenEndpointError } from "../../src/oauth/credential-protocol/exchange";
import { CREDENTIAL_PROVIDER_POLICIES, credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { KiroTokenRefreshError } from "../../src/oauth/kiro";
import { NousTokenError } from "../../src/oauth/nous";
import { OAUTH_PROVIDERS } from "../../src/oauth/provider-table";
import { XaiTokenRequestError } from "../../src/oauth/xai";
import { GrokLegacyOAuthError } from "../../src/providers/grok-legacy-oauth";

const kind = (provider: string, error: unknown) => classifyExchangeFailure(error, credentialProviderPolicy(provider)).kind;
const terminal = (provider: string, error: unknown) => classifyExchangeFailure(error, credentialProviderPolicy(provider)).terminal;

describe("provider classes", () => {
  test("every provider that can log in has an explicit entry", () => {
    expect(Object.keys(OAUTH_PROVIDERS).filter(id => !Object.hasOwn(CREDENTIAL_PROVIDER_POLICIES, id))).toEqual([]);
  });
  test("a provider nobody classified is never replayed", () => {
    expect(credentialProviderPolicy("brand-new")).toMatchObject({ class: "never-replay", issuer: "provider:brand-new" });
    expect(credentialProviderPolicy("constructor")).toMatchObject({ class: "never-replay", issuer: "provider:constructor" });
  });
  test("providers of one token authority share an issuer", () => {
    const issuer = (id: string) => credentialProviderPolicy(id).issuer;
    expect(issuer("anthropic2")).toBe(issuer("anthropic"));
    expect(issuer("grok-legacy-oauth")).toBe(issuer("xai"));
    expect(new Set(["anthropic", "xai", "chatgpt", "nous", "kimi", "kiro", "cursor", "github-copilot", "google-antigravity",
      "m365-copilot", "workbuddy-ai"].map(issuer)).size).toBe(11);
  });
  test("only long-lived keys are durable", () => {
    const durable = Object.entries(CREDENTIAL_PROVIDER_POLICIES).filter(([, policy]) => policy.class === "durable").map(([id]) => id).sort();
    expect(durable).toEqual(["command-code", "devin", "dsh-account", "meta-muse", "orcarouter-oauth", "zed"]);
  });
});

describe("outcome of a failed exchange", () => {
  for (const [name, provider, error, expected] of [
    ["proven unsent", "kimi", new CredentialNotSentError("dns"), "not-sent"],
    ["Anthropic's own proof", "anthropic", new AnthropicTokenError("dns", undefined, undefined, true), "not-sent"],
    ["429", "kimi", new OAuthTokenEndpointError(429, undefined, "slow"), "refused"],
    ["429 from Nous, which may follow consumption", "nous", new NousTokenError(429, undefined, "slow"), "uncertain"],
    ["an OAuth code on 400", "google-antigravity", new OAuthTokenEndpointError(400, "invalid_grant", "dead"), "refused"],
    ["a request error code on 400", "m365-copilot", new OAuthTokenEndpointError(400, "invalid_client", "bad"), "refused"],
    ["400 without a code", "kimi", new OAuthTokenEndpointError(400, undefined, "html"), "uncertain"],
    ["400 with an unknown code", "kimi", new OAuthTokenEndpointError(400, "gateway_said_no", "html"), "uncertain"],
    ["any Kiro 400", "kiro", new KiroTokenRefreshError(400), "refused"],
    ["500", "xai", new XaiTokenRequestError(500), "uncertain"],
    ["500 whose body claims invalid_grant", "xai", new XaiTokenRequestError(500, "invalid_grant"), "uncertain"],
    ["Anthropic 503", "anthropic", new AnthropicTokenError("busy", 503, undefined), "uncertain"],
    ["a network error", "xai", new XaiTokenRequestError(undefined, undefined, "network"), "uncertain"],
    ["a legacy Grok 5xx", "grok-legacy-oauth", new GrokLegacyOAuthError("provider_unreachable", "down", 502), "uncertain"],
    ["a timeout", "cursor", new DOMException("late", "TimeoutError"), "uncertain"],
    ["a message that only mentions a code", "cursor", new Error("proxy page: invalid_grant"), "uncertain"],
    ["a bare connection error", "kimi", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), "uncertain"],
  ] as const) {
    test(name + " is " + expected, () => { expect(kind(provider, error)).toBe(expected); });
  }
  test("only codes that end the login are terminal", () => {
    expect(classifyExchangeFailure(new KiroTokenRefreshError(401, "bad_credentials"), credentialProviderPolicy("kiro")))
      .toMatchObject({ kind: "refused", terminal: true });
    expect(kind("kiro", new KiroTokenRefreshError(401))).toBe("uncertain");
    expect(terminal("xai", new XaiTokenRequestError(400, "invalid_grant"))).toBe(true);
    expect(terminal("nous", new NousTokenError(undefined, "refresh_token_reused", "no replacement", { terminal: true }))).toBe(true);
    expect(terminal("chatgpt", new ChatGptTokenError(401, "refresh_token_invalidated", true, "dead"))).toBe(true);
    expect(terminal("m365-copilot", new OAuthTokenEndpointError(400, "invalid_client", "bad"))).toBe(false);
    expect(terminal("kiro", new KiroTokenRefreshError(400, undefined, true))).toBe(false);
    expect(terminal("xai", new XaiTokenRequestError(500, "invalid_grant"))).toBe(false);
  });
});
