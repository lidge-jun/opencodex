import { describe, expect, test } from "bun:test";
import {
  HUB_CLIENT_FACTS,
  HUB_CLIENT_IDS,
  getHubClientFacts,
  isHubCapabilitySupported,
  listHubClientFacts,
  supportsMcpTransport,
  type CapabilityFact,
} from "../../src/hub/client-facts";

describe("hub client facts", () => {
  test("covers all eight supported hub clients with matching ids and frozen tables", () => {
    expect(HUB_CLIENT_IDS).toEqual([
      "claude",
      "codex",
      "gemini-cli",
      "grok",
      "opencode",
      "openclaw",
      "hermes",
      "kimi",
    ]);
    const list = listHubClientFacts();
    expect(list).toHaveLength(8);
    expect(Object.isFrozen(HUB_CLIENT_FACTS)).toBe(true);
    for (const id of HUB_CLIENT_IDS) {
      const facts = getHubClientFacts(id);
      expect(facts.id).toBe(id);
      expect(facts.label.length).toBeGreaterThan(0);
      expect(Object.isFrozen(facts)).toBe(true);
      expect(Object.isFrozen(facts.mcp)).toBe(true);
    }
  });

  test("unverified capability cells strictly default to unsupported", () => {
    for (const facts of listHubClientFacts()) {
      const cells: CapabilityFact[] = [
        facts.mcp.transports.stdio,
        facts.mcp.transports.http,
        facts.mcp.transports.sse,
        facts.mcp.cwd,
        facts.mcp.enabledFlag,
        facts.skills,
        facts.globalPrompt,
      ];
      for (const cell of cells) {
        if (cell.status === "unverified") {
          expect(cell.supported).toBe(false);
          expect(isHubCapabilitySupported(cell)).toBe(false);
        } else {
          expect(isHubCapabilitySupported(cell)).toBe(cell.supported);
        }
      }
    }
    expect(isHubCapabilitySupported({ status: "unverified", supported: true })).toBe(false);
  });

  test("records verified MCP formats, container paths, and key shapes for all eight clients", () => {
    expect(getHubClientFacts("claude").mcp).toMatchObject({
      format: "json",
      containerPath: ["mcpServers"],
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
    });
    expect(getHubClientFacts("codex").mcp).toMatchObject({
      format: "toml",
      containerPath: ["mcp_servers"],
      envKey: "env",
      httpHeadersKey: "http_headers",
      commandIsArray: false,
    });
    expect(getHubClientFacts("gemini-cli").mcp).toMatchObject({
      format: "json",
      containerPath: ["mcpServers"],
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
    });
    expect(getHubClientFacts("grok").mcp).toMatchObject({
      format: "toml",
      containerPath: ["mcp_servers"],
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
    });
    expect(getHubClientFacts("opencode").mcp).toMatchObject({
      format: "jsonc",
      containerPath: ["mcp"],
      envKey: "environment",
      httpHeadersKey: "headers",
      commandIsArray: true,
    });
    expect(getHubClientFacts("openclaw").mcp).toMatchObject({
      format: "json5",
      containerPath: ["mcp", "servers"],
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
    });
    expect(getHubClientFacts("hermes").mcp).toMatchObject({
      format: "yaml",
      containerPath: ["mcp_servers"],
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
    });
    expect(getHubClientFacts("kimi").mcp).toMatchObject({
      format: "json",
      containerPath: ["mcpServers"],
      envKey: "env",
      httpHeadersKey: "headers",
      commandIsArray: false,
    });
  });

  test("transport support helper reflects verified client transport boundaries", () => {
    for (const id of HUB_CLIENT_IDS) {
      expect(supportsMcpTransport(id, "stdio")).toBe(true);
      expect(supportsMcpTransport(id, "http")).toBe(true);
    }
    expect(supportsMcpTransport("codex", "sse")).toBe(false);
    expect(supportsMcpTransport("claude", "sse")).toBe(true);
    expect(supportsMcpTransport("gemini-cli", "sse")).toBe(true);
    expect(supportsMcpTransport("openclaw", "sse")).toBe(true);
  });

  test("keeps unverified global prompts and cwd flags explicitly unsupported", () => {
    expect(isHubCapabilitySupported(getHubClientFacts("grok").globalPrompt)).toBe(false);
    expect(isHubCapabilitySupported(getHubClientFacts("openclaw").globalPrompt)).toBe(false);
    expect(isHubCapabilitySupported(getHubClientFacts("kimi").globalPrompt)).toBe(false);
    expect(isHubCapabilitySupported(getHubClientFacts("claude").mcp.cwd)).toBe(false);
    expect(isHubCapabilitySupported(getHubClientFacts("opencode").mcp.cwd)).toBe(false);
    expect(isHubCapabilitySupported(getHubClientFacts("hermes").mcp.cwd)).toBe(false);
    expect(isHubCapabilitySupported(getHubClientFacts("kimi").mcp.cwd)).toBe(false);
  });
});
