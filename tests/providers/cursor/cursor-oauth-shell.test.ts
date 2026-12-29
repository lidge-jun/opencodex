import { describe, expect, test } from "bun:test";
import { buildInitProviders } from "../../../src/cli/init";
import { isOAuthProvider, listOAuthProviders } from "../../../src/oauth";
import { deriveProviderPresets } from "../../../src/providers/derive";

describe("Cursor provider routing + standalone OAuth module", () => {
  test("cursor is exposed through OAuth provider routing", () => {
    expect(isOAuthProvider("cursor")).toBe(true);
    expect(listOAuthProviders()).toContain("cursor");
  });

  test("cursor is exposed through init and dashboard preset as an experimental OAuth provider", () => {
    const cursor = buildInitProviders().find(provider => provider.id === "cursor");

    expect(cursor).toMatchObject({
      id: "cursor",
      adapter: "cursor",
      kind: "oauth",
      defaultModel: "auto",
    });
    expect(cursor?.label.toLowerCase()).toContain("experimental");
    expect(deriveProviderPresets().find(preset => preset.id === "cursor")).toMatchObject({
      id: "cursor",
      adapter: "cursor",
      auth: "oauth",
      defaultModel: "auto",
    });
  });

  test("OAuth module stays standalone — no local fs/process/http2 (network only via fetch)", async () => {
    const source = await Bun.file("src/oauth/cursor.ts").text();

    expect(source).not.toContain("node:fs");
    expect(source).not.toContain("node:http2");
    expect(source).not.toContain("child_process");
    expect(source).not.toContain("spawn(");
    expect(source).not.toContain("exec(");
  });
});
