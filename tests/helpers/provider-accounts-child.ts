/**
 * A real proxy for tests/cli/cli-provider-accounts-parity.test.ts, or one CLI command against it.
 *
 * It is its own process because Bun fixes `homedir()` when a process starts: the Grok and Vibe profile
 * stores live under the home directory, so a server inside the test process could write to the real one.
 * xAI and Anthropic are answered here and every other external request is refused.
 */
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = process.env.PROVIDER_ACCOUNTS_ROOT;
if (!root || homedir() !== join(root, "home") || process.env.OPENCODEX_HOME !== join(root, "ocx") || process.env.OCX_TEST_HOME_GUARD !== "1") {
  throw new Error("The provider-accounts helper requires its isolated homes");
}

if (process.argv[2] === "cli") {
  const { cmdAccount } = await import("../../src/cli/account");
  process.exit(await cmdAccount(JSON.parse(process.argv[4]!) as string[], { baseUrl: process.argv[3]! }));
}

const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const flag = (name: string) => existsSync(join(root, name));
const weekly = { config: { creditUsagePercent: 37, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2027-01-15T08:00:00Z" } } };

function upstream(url: URL): Response | undefined {
  if (url.host === "auth.x.ai") {
    if (url.pathname.endsWith("openid-configuration")) {
      return Response.json({
        authorization_endpoint: "https://auth.x.ai/authorize", token_endpoint: "https://auth.x.ai/token",
        device_authorization_endpoint: "https://auth.x.ai/device",
      });
    }
    if (url.pathname === "/device") {
      return Response.json({ device_code: "device-secret", user_code: "ABCD-EFGH", verification_uri: "https://auth.x.ai/activate", expires_in: 600, interval: 1 });
    }
    if (!flag("approved")) return Response.json({ error: "authorization_pending" }, { status: 400 });
    return Response.json({ access_token: jwt(flag("second-user") ? { sub: "xai-user-2", email: "second@example.test" } : { sub: "xai-user", email: "person@example.test" }), refresh_token: "refresh-secret", expires_in: 3600 });
  }
  if (url.host === "cli-chat-proxy.grok.com") {
    if (flag("legacy-privacy")) return Response.json({ error: "Denied [WKE=privacy-mode:legacy]" }, { status: 403 });
    if (flag("monthly-only")) {
      return url.searchParams.get("format") === "credits" ? Response.json({ config: {} })
        : Response.json({ config: { monthlyLimit: { val: 5000 }, used: { val: 1250 }, billingPeriodEnd: "2027-01-15T08:00:00Z" } });
    }
    return Response.json(weekly);
  }
  if (url.host === "api.anthropic.com") {
    return Response.json({ five_hour: { utilization: 25, resets_at: "2027-01-15T08:00:00Z" }, seven_day: { utilization: 60, resets_at: "2027-01-20T08:00:00Z" } });
  }
  return undefined;
}

const nativeFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
  const answer = upstream(url);
  if (!answer) throw new Error(`External request refused by the provider-accounts helper: ${url.host}`);
  return answer;
}) as typeof fetch;

const { saveConfig } = await import("../../src/config");
const { startServer } = await import("../../src/server");
// The local-only routes compare the request origin with the configured port, as `ocx start` saves it.
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = probe.port!;
await probe.stop(true);
saveConfig({ port, hostname: "127.0.0.1", defaultProvider: "test", providers: {
  test: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true },
} } as Parameters<typeof saveConfig>[0]);
const server = startServer(port);
writeFileSync(join(root, "ready"), String(server.port));
