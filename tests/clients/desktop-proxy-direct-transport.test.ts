import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

describe("desktop management transport", () => {
  const source = readFileSync(repoPath("desktop", "src-tauri", "src", "proxy.rs"), "utf8");

  test("the proxy client disables system proxy resolution for its loopback traffic", () => {
    // Line comments are stripped first: a .no_proxy() that only exists in prose must not
    // satisfy the contract.
    const code = source.replace(/\/\/[^\n]*/g, "");
    const builder = code.split("Client::builder()")[1]?.split(".build()")[0];
    expect(builder).toBeDefined();
    expect(builder).toContain(".no_proxy()");
  });
});
