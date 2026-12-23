import { expect, test } from "bun:test";
import { buildClaudeEnv, buildNativeClaudeEnv } from "../../src/cli/claude";
import type { AuthDetectDeps } from "../../src/claude/auth-detect";
import type { OcxConfig } from "../../src/types";

/**
 * Bun loads the working directory's `.env*` before opencodex runs. Those values may
 * feed opencodex config interpolation, but launching `claude` directly never sees
 * them, so neither may the Claude Code child that `ocx claude` starts.
 */

const config = { port: 10100, defaultProvider: "openai", providers: {} } as unknown as OcxConfig;
const subscriber: Omit<Partial<AuthDetectDeps>, "env"> = {
  readClaudeJson: () => ({ oauthAccount: { emailAddress: "user-fixture" } }),
  credentialsFileExists: () => false,
  keychainProbe: () => "absent",
};

const parent = { PATH: "/usr/bin", HOME: "/home/user-fixture", DATABASE_URL_SHELL: "postgres://shell" };
const projectDotenvEnv = { DATABASE_URL: "postgres://dev", PORT: "3001", REDIS_URL: "redis://dev" };
const bunEnv = { ...parent, ...projectDotenvEnv };

test("proxy launch drops project dotenv values and keeps the parent environment", () => {
  const env = buildClaudeEnv(config, 10100, bunEnv, {}, {
    authDetect: subscriber, preBunAnthropicSlots: [], projectDotenvEnv,
  });
  expect(env.DATABASE_URL).toBeUndefined();
  expect(env.PORT).toBeUndefined();
  expect(env.REDIS_URL).toBeUndefined();
  expect(env.PATH).toBe("/usr/bin");
  expect(env.DATABASE_URL_SHELL).toBe("postgres://shell");
  // opencodex still writes its own routing after the strip.
  expect(env.ANTHROPIC_BASE_URL).toStartWith("http://");
});

test("native launch drops project dotenv values and keeps the parent environment", () => {
  const env = buildNativeClaudeEnv(config, bunEnv, { preBunAnthropicSlots: [], projectDotenvEnv });
  expect(env.DATABASE_URL).toBeUndefined();
  expect(env.PORT).toBeUndefined();
  expect(env.HOME).toBe("/home/user-fixture");
});

test("a value opencodex changed after startup is its own and survives", () => {
  const env = buildNativeClaudeEnv(config, { ...bunEnv, PORT: "10100" }, { preBunAnthropicSlots: [], projectDotenvEnv });
  expect(env.PORT).toBe("10100");
  expect(env.DATABASE_URL).toBeUndefined();
});

test("without a launcher name list the environment passes through unchanged", () => {
  const env = buildNativeClaudeEnv(config, bunEnv, { preBunAnthropicSlots: [], projectDotenvEnv: null });
  expect(env.DATABASE_URL).toBe("postgres://dev");
});

test("a project dotenv compact window does not come back through auto-context", () => {
  const dotenv = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000" };
  const env = buildClaudeEnv(config, 10100, { ...parent, ...dotenv }, {}, {
    authDetect: subscriber, preBunAnthropicSlots: [], projectDotenvEnv: dotenv,
  });
  const clean = buildClaudeEnv(config, 10100, parent, {}, { authDetect: subscriber, preBunAnthropicSlots: [], projectDotenvEnv: {} });
  expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(clean.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
});
