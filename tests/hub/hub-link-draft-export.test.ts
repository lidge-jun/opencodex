import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importClientHubItems } from "../../src/hub/import";
import { HUB_LINK_DRAFT_TTL_MS, HubLinkDraftStore } from "../../src/hub/link-draft";
import { exportHubItemsToLink } from "../../src/hub/link-export";
import {
  HUB_LINK_MAX_BYTES,
  HUB_LINK_PREFIX,
  HubLinkError,
  parseHubImportLink,
} from "../../src/hub/link-parser";
import { hubSecretsPathForHome } from "../../src/hub/secrets";
import { getHubItemByKindAndName, listHubItems } from "../../src/hub/store";
import { ocxDbPathForHome, openOcxDb } from "../../src/state/db/open";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeRawLink(payload: unknown): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${HUB_LINK_PREFIX}?data=${encoded}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hub deep-link parser security rules", () => {
  test("accepts valid schema=1 MCP/skill/prompt payload with key-only env and headers", () => {
    const link = encodeRawLink({
      schema: 1,
      items: [
        {
          kind: "mcp",
          name: "github",
          description: "GitHub MCP",
          spec: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            cwd: "/opt/mcp",
            env: ["GITHUB_TOKEN"],
          },
        },
        {
          kind: "mcp",
          name: "docs",
          spec: {
            transport: "http",
            url: "https://docs.example.com/mcp",
            headers: ["Authorization"],
          },
        },
        {
          kind: "skill",
          name: "audit",
          spec: { format: "skill-md", content: "# Audit\nVerify bounds." },
        },
      ],
    });
    const parsed = parseHubImportLink(link);
    expect(parsed.schema).toBe(1);
    expect(parsed.items).toHaveLength(3);
    expect(parsed.items[0]!.spec.env).toEqual(["GITHUB_TOKEN"]);
    expect(parsed.items[1]!.spec.headers).toEqual(["Authorization"]);
  });

  test("rejects schema, cap, enabled-key, var-expansion, secret-value, cwd, and URL violations", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["wrong schema version", encodeRawLink({ schema: 2, items: [{ kind: "prompt", name: "p", spec: { content: "hi" } }] }), "HUB_LINK_UNSUPPORTED_SCHEMA"],
      ["0 items", encodeRawLink({ schema: 1, items: [] }), "HUB_LINK_ITEM_COUNT"],
      ["9 items (>8 cap)", encodeRawLink({
        schema: 1,
        items: Array.from({ length: 9 }, (_, i) => ({ kind: "prompt", name: `p${i}`, spec: { content: "x" } })),
      }), "HUB_LINK_ITEM_COUNT"],
      ["enabled key at item level", encodeRawLink({
        schema: 1,
        items: [{ kind: "prompt", name: "p", enabled: true, spec: { content: "x" } }],
      }), "HUB_LINK_ENABLED_FORBIDDEN"],
      ["enabled key inside spec", encodeRawLink({
        schema: 1,
        items: [{ kind: "prompt", name: "p", spec: { content: "x", enabled: false } }],
      }), "HUB_LINK_ENABLED_FORBIDDEN"],
      ["${NAME} expansion", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", args: ["${SECRET_TOKEN}"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["$NAME expansion", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", args: ["$HOME/bin"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["%NAME% expansion", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "cmd", args: ["%USERPROFILE%"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["env object with value", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", env: { TOKEN: "sk-123" } } }],
      }), "HUB_LINK_SECRET_VALUES_FORBIDDEN"],
      ["headers object with value", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https://example.com", headers: { Authorization: "Bearer x" } } }],
      }), "HUB_LINK_SECRET_VALUES_FORBIDDEN"],
      ["env array entry with KEY=VALUE", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", env: ["TOKEN=sk-123"] } }],
      }), "HUB_LINK_SECRET_VALUES_FORBIDDEN"],
      ["headers array entry with Header: value", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https://example.com", headers: ["Authorization: Bearer x"] } }],
      }), "HUB_LINK_SECRET_VALUES_FORBIDDEN"],
      ["UNC cwd with backslashes", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", cwd: "\\\\evil-host\\share" } }],
      }), "HUB_LINK_INVALID_CWD"],
      ["UNC cwd with forward slashes", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", cwd: "//evil-host/share" } }],
      }), "HUB_LINK_INVALID_CWD"],
      ["relative cwd", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", cwd: "./workspace" } }],
      }), "HUB_LINK_INVALID_CWD"],
      ["traversal cwd", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", cwd: "/opt/../etc" } }],
      }), "HUB_LINK_INVALID_CWD"],
      ["non-http(s) url", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "file:///etc/passwd" } }],
      }), "HUB_LINK_INVALID_URL"],
      ["url with userinfo", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https://user:pass@example.com/mcp" } }],
      }), "HUB_LINK_INVALID_URL"],
      ["url with empty userinfo @", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https://:@example.com/mcp" } }],
      }), "HUB_LINK_INVALID_URL"],
      ["non-ocx scheme", `https://v1/import?data=${Buffer.from("{}").toString("base64url")}`, "HUB_LINK_INVALID_FORMAT"],
      ["oversized >16 KiB link", encodeRawLink({
        schema: 1,
        items: [{ kind: "prompt", name: "huge", spec: { content: "A".repeat(HUB_LINK_MAX_BYTES) } }],
      }), "HUB_LINK_TOO_LARGE"],
      ["shadowed spec.env object", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", env: ["OK"], spec: { command: "npx", env: { TOKEN: "leaked" } } }],
      }), "HUB_LINK_INVALID_ITEM"],
      ["unknown spec.http_headers secret map", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https://example.com", http_headers: { Auth: "Bearer x" } } }],
      }), "HUB_LINK_SECRET_VALUES_FORBIDDEN"],
      ["case-insensitive ENABLED key", encodeRawLink({
        schema: 1,
        items: [{ kind: "prompt", name: "p", ENABLED: true, spec: { content: "x" } }],
      }), "HUB_LINK_ENABLED_FORBIDDEN"],
      ["prototype pollution key", `${HUB_LINK_PREFIX}?data=${Buffer.from('{"schema":1,"items":[{"kind":"prompt","name":"p","spec":{"content":"x","__proto__":{"polluted":true}}}]}', "utf8").toString("base64url")}`, "HUB_LINK_INVALID_FORMAT"],
      ["https:@evil.com userinfo bypass", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https:@evil.com" } }],
      }), "HUB_LINK_INVALID_URL"],
      ["https://evil.com\\foo backslash bypass", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { url: "https://evil.com\\foo" } }],
      }), "HUB_LINK_INVALID_URL"],
      ["mixed-slash UNC cwd /\\evil\\share", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", cwd: "/\\evil\\share" } }],
      }), "HUB_LINK_INVALID_CWD"],
      ["mixed-slash UNC command \\/evil/bin", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "\\/evil/bin" } }],
      }), "HUB_LINK_INVALID_COMMAND"],
      ["positional $1 expansion", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", args: ["$1"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["unclosed ${ expansion", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", args: ["${UNCLOSED"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["command substitution $(whoami)", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "npx", args: ["$(whoami)"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["Windows %ProgramFiles(x86)% expansion", encodeRawLink({
        schema: 1,
        items: [{ kind: "mcp", name: "m", spec: { command: "cmd", args: ["%ProgramFiles(x86)%"] } }],
      }), "HUB_LINK_VAR_EXPANSION_FORBIDDEN"],
      ["path separator in spec.filename", encodeRawLink({
        schema: 1,
        items: [{ kind: "prompt", name: "p", spec: { content: "hi", filename: "../evil.md" } }],
      }), "HUB_LINK_INVALID_ITEM"],
    ];
    for (const [label, link, expectedCode] of cases) {
      let caught: unknown;
      try {
        parseHubImportLink(link);
      } catch (err) {
        caught = err;
      }
      expect(caught, label).toBeInstanceOf(HubLinkError);
      expect((caught as HubLinkError).code, label).toBe(expectedCode);
    }
  });
});

describe("hub single-slot in-memory draft store", () => {
  test("never writes to disk on preview, rejects concurrent overwrite, enforces 10-min TTL, and confirms desired=off", () => {
    const ocxHome = makeTempDir("ocx-hub-draft-");
    let nowMs = 1_700_000_000_000;
    const store = new HubLinkDraftStore({ now: () => nowMs });

    const linkA = encodeRawLink({
      schema: 1,
      items: [{ kind: "mcp", name: "alpha", spec: { command: "npx", args: ["-y", "alpha-mcp"], env: ["ALPHA_KEY"] } }],
    });
    const linkB = encodeRawLink({
      schema: 1,
      items: [{ kind: "prompt", name: "beta", spec: { content: "Beta prompt" } }],
    });

    const draftA = store.preview(linkA);
    // 0 files created in ocxHome on preview (strictly in-memory).
    expect(readdirSync(ocxHome)).toEqual([]);

    // New incoming link while draftA is active is rejected WITHOUT overwriting draftA.
    let conflictErr: unknown;
    try {
      store.preview(linkB);
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(HubLinkError);
    expect((conflictErr as HubLinkError).code).toBe("HUB_LINK_DRAFT_ACTIVE");
    expect(store.getActiveDraft()?.draftId).toBe(draftA.draftId);
    expect(store.getActiveDraft()?.previewFingerprint).toBe(draftA.previewFingerprint);

    const handle = openOcxDb({ path: ocxDbPathForHome(ocxHome) });
    try {
      // Mismatched fingerprint is rejected without clearing the active draft.
      expect(() => store.confirm(handle, "0".repeat(64))).toThrow("fingerprint mismatch");
      expect(store.getActiveDraft()?.draftId).toBe(draftA.draftId);
      expect(listHubItems(handle)).toHaveLength(0);

      // Still active 1ms before 10-minute TTL; expires at exact 10-minute mark.
      nowMs += HUB_LINK_DRAFT_TTL_MS - 1;
      expect(store.getActiveDraft()?.draftId).toBe(draftA.draftId);
      nowMs += 1;
      let expiredErr: unknown;
      try {
        store.confirm(handle, draftA.previewFingerprint);
      } catch (err) {
        expiredErr = err;
      }
      expect(expiredErr).toBeInstanceOf(HubLinkError);
      expect((expiredErr as HubLinkError).code).toBe("HUB_LINK_DRAFT_EXPIRED");

      // After expiration, slot is open for linkB; confirm imports with enabled=false (desired=off).
      const draftB = store.preview(linkB, { handle });
      const confirmed = store.confirm(handle, draftB.previewFingerprint);
      expect(confirmed.desiredDefault).toBe("off");
      expect(confirmed.draftCleared).toBe(true);
      expect(confirmed.imported).toHaveLength(1);
      expect(confirmed.imported[0]!.enabled).toBe(false);
      expect(store.getActiveDraft()).toBeNull();

      const persisted = getHubItemByKindAndName(handle, "prompt", "beta")!;
      expect(persisted.enabled).toBe(false);

      // Overwriting an existing secret-bearing item via link confirm prunes orphaned secrets and sets desired=off.
      const oldSecret = "planted_old_secret_to_prune_554433";
      importClientHubItems(handle, ocxHome, {
        candidates: [{
          kind: "mcp",
          name: "alpha",
          spec: { transport: "stdio", command: "npx", args: ["-y", "old"] },
          envSecrets: { ALPHA_KEY: oldSecret },
        }],
        enabled: true,
      });
      const overwriteDraft = store.preview(linkA, { handle });
      const overwritten = store.confirm(handle, overwriteDraft.previewFingerprint, {
        onCollision: "overwrite",
        homeDir: ocxHome,
      });
      expect(overwritten.updated).toHaveLength(1);
      expect(overwritten.updated[0]!.enabled).toBe(false);
      expect(readFileSync(hubSecretsPathForHome(ocxHome), "utf8")).not.toContain(oldSecret);
    } finally {
      handle.close();
    }
  });
});

describe("hub secret-free link export", () => {
  test("strips all planted secret values and hubsec_ refs while preserving env/header key names", () => {
    const ocxHome = makeTempDir("ocx-hub-export-");
    const plantedEnv = "planted_export_env_secret_9876543210";
    const plantedHeader = "planted_export_header_secret_0123456789";
    const handle = openOcxDb({ path: ocxDbPathForHome(ocxHome) });
    try {
      importClientHubItems(handle, ocxHome, {
        candidates: [{
          kind: "mcp",
          name: "vault-mcp",
          description: "Vault server",
          spec: {
            transport: "http",
            url: "https://mcp.example.com/v1",
          },
          envSecrets: { VAULT_TOKEN: plantedEnv },
          headerSecrets: { Authorization: plantedHeader, "X-Tenant": "tenant_secret_val_xyz" },
        }],
      });

      const item = getHubItemByKindAndName(handle, "mcp", "vault-mcp")!;
      expect(item.secretRefs.length).toBe(3);

      const exported = exportHubItemsToLink([item], {
        homeDir: ocxHome,
        knownSecretValues: [plantedEnv, plantedHeader, "tenant_secret_val_xyz"],
      });
      expect(exported.link.startsWith(`${HUB_LINK_PREFIX}?data=`)).toBe(true);
      expect(exported.strippedSecretCount).toBe(3);

      const decoded = Buffer.from(new URL(exported.link).searchParams.get("data")!, "base64url").toString("utf8");
      for (const secret of [plantedEnv, plantedHeader, "tenant_secret_val_xyz", ...item.secretRefs]) {
        expect(exported.link).not.toContain(secret);
        expect(decoded).not.toContain(secret);
      }
      expect(decoded).not.toContain("hubsec_");
      expect(decoded).not.toContain('"enabled"');

      const parsed = parseHubImportLink(exported.link);
      expect(parsed.items).toHaveLength(1);
      expect(parsed.items[0]!.spec.env).toEqual(["VAULT_TOKEN"]);
      expect(parsed.items[0]!.spec.headers).toEqual(["Authorization", "X-Tenant"]);

      // Corrupt hub-secrets.json must fail closed instead of silently disabling secret-leak checks.
      writeFileSync(hubSecretsPathForHome(ocxHome), "{corrupt-json");
      expect(() => exportHubItemsToLink([item], { homeDir: ocxHome })).toThrow("invalid JSON");
    } finally {
      handle.close();
    }
  });
});
