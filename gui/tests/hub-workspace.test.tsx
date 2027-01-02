import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { installDom, type DomHarnessWithHost } from "./helpers/dom-harness";

interface RecordedRequest {
  url: string;
  method: string;
  body: unknown;
}

let dom: DomHarnessWithHost;
let container: HTMLElement;
let requests: RecordedRequest[];
let apiBase: string;
let mountCounter = 0;
let copiedTexts: string[];
let hubItemsPayload: unknown[];
let planHandler: (body: Record<string, unknown>) => Response;
let applyHandler: (body: Record<string, unknown>) => Response;
let deleteHandler: (url: string) => Response;
let shareHandler: (url: string) => Response;
let importHandler: (body: Record<string, unknown>) => Response;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function sampleItems() {
  return [
    {
      id: "hub_mcp_1",
      kind: "mcp",
      name: "postgres-mcp",
      description: "Read-only analytics database",
      enabled: false,
      revision: 3,
      contentSha256: "a".repeat(64),
      createdAtMs: 1700000000000,
      updatedAtMs: 1700000001000,
      updatedByEngine: "ts",
      secretEnvKeys: ["PGPASSWORD"],
      secretHeaderKeys: ["X-API-Key"],
      spec: {
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-postgres"],
        cwd: "/srv/workspace",
        env: { PGPASSWORD: "raw-secret-must-never-render" },
        secretRefs: ["hubsec_0123456789abcdef0123456789abcdef"],
      },
      targets: [
        {
          itemId: "hub_mcp_1",
          clientId: "claude",
          profileId: "default",
          targetPath: "/home/user/.claude.json",
          targetKey: "postgres-mcp",
          desiredEnabled: false,
          state: "foreign",
          shadowedByPath: null,
          lastError: null,
          appliedAtMs: null,
          updatedAtMs: 1700000001000,
        },
        {
          itemId: "hub_mcp_1",
          clientId: "codex",
          profileId: "default",
          targetPath: "/home/user/.codex/config.toml",
          targetKey: "postgres-mcp",
          desiredEnabled: true,
          state: "drifted",
          shadowedByPath: null,
          lastError: null,
          appliedAtMs: 1700000000500,
          updatedAtMs: 1700000001000,
        },
      ],
    },
    {
      id: "hub_skill_1",
      kind: "skill",
      name: "repo-review",
      description: "Code review checklist skill",
      enabled: true,
      revision: 1,
      contentSha256: "b".repeat(64),
      createdAtMs: 1700000000000,
      updatedAtMs: 1700000001000,
      updatedByEngine: "ts",
      secretEnvKeys: [],
      secretHeaderKeys: [],
      spec: { filename: "SKILL.md", content: "# Review" },
      targets: [
        {
          itemId: "hub_skill_1",
          clientId: "codex",
          profileId: "default",
          targetPath: "/home/user/.codex/skills/repo-review/SKILL.md",
          targetKey: "repo-review",
          desiredEnabled: true,
          state: "applied",
          shadowedByPath: null,
          lastError: null,
          appliedAtMs: 1700000000500,
          updatedAtMs: 1700000001000,
        },
      ],
    },
    {
      id: "hub_prompt_1",
      kind: "prompt",
      name: "release-notes",
      description: "Structured release summary",
      enabled: false,
      revision: 2,
      contentSha256: "c".repeat(64),
      createdAtMs: 1700000000000,
      updatedAtMs: 1700000001000,
      updatedByEngine: "ts",
      secretEnvKeys: [],
      secretHeaderKeys: [],
      spec: { filename: "AGENTS.md", content: "Summarize release" },
      targets: [
        {
          itemId: "hub_prompt_1",
          clientId: "codex",
          profileId: "default",
          targetPath: "/home/user/.codex/AGENTS.md",
          targetKey: "release-notes",
          desiredEnabled: false,
          state: "shadowed",
          shadowedByPath: "/home/user/.codex/AGENTS.override.md",
          lastError: null,
          appliedAtMs: null,
          updatedAtMs: 1700000001000,
        },
      ],
    },
  ];
}

function buttonByText(text: string, root: ParentNode = container): HTMLButtonElement {
  const match = [...root.querySelectorAll("button")].find(btn => btn.textContent?.trim() === text);
  if (!match) throw new Error(`Missing button with text: ${text}`);
  return match;
}

async function settle() {
  await act(async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await dom.window.happyDOM.waitUntilComplete();
  });
}

async function render(node: ReactNode) {
  const { LanguageProvider } = await import("../src/i18n/provider");
  await dom.mount(<LanguageProvider>{node}</LanguageProvider>);
  await settle();
}

beforeEach(() => {
  dom = installDom({
    url: "http://localhost/#integrations",
    navigatorLanguage: "en-US",
    windowGlobals: ["sessionStorage"],
    saveGlobals: ["fetch"],
    createHost: true,
  });
  container = dom.host;
  requests = [];
  copiedTexts = [];
  apiBase = `http://ocx-hub-test-${++mountCounter}.invalid`;
  hubItemsPayload = sampleItems();

  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        copiedTexts.push(value);
      },
    },
  });

  planHandler = () => json({
    planFingerprint: "fp_initial_1234567890abcdef",
    items: [
      {
        itemId: "hub_mcp_1",
        clientId: "claude",
        profileId: "default",
        targetPath: "/home/user/.claude.json",
        targetKey: "postgres-mcp",
        previousState: "foreign",
        classifiedState: "foreign",
        action: "noop",
        reason: "foreign-entry-unowned",
        shadowedByPath: null,
        missingSecretRefs: [],
      },
      {
        itemId: "hub_mcp_1",
        clientId: "cursor",
        profileId: "default",
        targetPath: "/home/user/.cursor/mcp.json",
        targetKey: "postgres-mcp",
        previousState: null,
        classifiedState: "absent",
        action: "create",
        reason: "create-missing-entry",
        shadowedByPath: null,
        missingSecretRefs: [],
      },
    ],
  });

  applyHandler = body => json({
    ok: true,
    planFingerprint: String(body.planFingerprint ?? ""),
    executed: [{
      item: {
        itemId: "hub_mcp_1",
        clientId: "cursor",
        profileId: "default",
        targetPath: "/home/user/.cursor/mcp.json",
        targetKey: "postgres-mcp",
        previousState: null,
        classifiedState: "absent",
        action: "create",
        reason: "create-missing-entry",
        shadowedByPath: null,
        missingSecretRefs: [],
      },
    }],
    skipped: [{
      itemId: "hub_mcp_1",
      clientId: "claude",
      profileId: "default",
      targetPath: "/home/user/.claude.json",
      targetKey: "postgres-mcp",
      previousState: "foreign",
      classifiedState: "foreign",
      action: "noop",
      reason: "foreign-entry-unowned",
      shadowedByPath: null,
      missingSecretRefs: [],
    }],
  });

  deleteHandler = url => json({ ok: true, id: url.split("/").pop(), deleted: true, deletedSecretCount: 1 });

  shareHandler = () => json({
    itemId: "hub_mcp_1",
    kind: "mcp",
    name: "postgres-mcp",
    schema: 1,
    link: "ocx://v1/import?data=eyJzY2hlbWEiOjF9",
    byteLength: 38,
    decodedByteLength: 12,
    strippedSecretCount: 2,
  });

  importHandler = body => json({
    dryRun: body.dryRun === true,
    imported: body.dryRun ? [] : [{ id: "hub_discovered_1" }],
    updated: [],
    skipped: [],
    collisions: [],
    preview: {
      entries: [
        {
          kind: "mcp",
          name: "sqlite-local",
          description: null,
          sourceClient: "claude",
          sourcePath: "/home/user/.claude.json",
          status: "new",
          collision: false,
          existingItemId: null,
          secretEnvKeys: ["DB_TOKEN"],
          secretHeaderKeys: [],
          redactedSpec: { command: "npx", args: ["-y", "mcp-sqlite"] },
          existingRedactedSpec: null,
          diff: [],
        },
      ],
      collisionCount: 0,
      newCount: 1,
      identicalCount: 0,
    },
  });

  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });

    if (url.includes("/api/hub/items") && url.endsWith("/share")) return shareHandler(url);
    if (url.includes("/api/hub/items/") && method === "DELETE") return deleteHandler(url);
    if (url.includes("/api/hub/items") && method === "GET") return json({ schema: "ocx.hub-items/1", items: hubItemsPayload });
    if (url.endsWith("/api/hub/plan") && method === "POST") return planHandler(body);
    if (url.endsWith("/api/hub/apply") && method === "POST") return applyHandler(body);
    if (url.endsWith("/api/hub/import") && method === "POST") return importHandler(body);

    if (url.includes("/api/orca/route")) return json({}, 404);
    if (url.includes("/api/client-integrations")) return json({ clients: [] });
    if (url.includes("/api/native-integrations")) return json({ clients: [] });
    if (url.includes("/api/keys")) return json({ keys: [] });
    if (url.includes("/api/claude-code")) return json({ enabled: false });
    if (url.includes("/api/claude-desktop/status")) return json({ desiredEnabled: false, installed: false, observedKind: "standard", applied: false, stale: false, activeProfile: null, appliedAt: null });
    if (url.includes("/api/grok")) return json({ present: false, models: [] });
    return json({});
  }) as typeof fetch, true);
});

afterEach(() => dom.teardown());

test("Hub sub-tabs display all 7 target ownership states separately, redact secrets, and navigate by keyboard", async () => {
  const { default: Integrations } = await import("../src/pages/Integrations");
  await render(<Integrations apiBase={apiBase} />);

  const hubTab = container.querySelector<HTMLButtonElement>("#integrations-tab-hub")!;
  await act(async () => { hubTab.click(); });
  await settle();

  expect(hubTab.getAttribute("aria-selected")).toBe("true");
  const stateBadges = [...container.querySelectorAll("[data-hub-target-state]")].map(
    el => el.getAttribute("data-hub-target-state"),
  );
  for (const expectedState of ["absent", "applied", "drifted", "foreign", "shadowed", "recovering", "unsupported"]) {
    expect(stateBadges).toContain(expectedState);
  }
  expect(container.querySelector("#integrations-panel-hub")?.querySelector("[data-integration-state]")).toBeNull();

  // Only redacted key names appear; injected raw secret values and hubsec_* refs never render.
  expect(container.textContent).toContain("postgres-mcp");
  expect(container.textContent).toContain("PGPASSWORD");
  expect(container.textContent).toContain("X-API-Key");
  expect(container.textContent).not.toContain("raw-secret-must-never-render");
  expect(container.textContent).not.toContain("hubsec_0123456789abcdef0123456789abcdef");

  // Keyboard tab navigation switches MCP -> Skills -> Prompts.
  const mcpTab = container.querySelector<HTMLButtonElement>("#hub-kind-tab-mcp")!;
  await act(async () => {
    mcpTab.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  await settle();
  expect(container.querySelector("#hub-kind-tab-skill")?.getAttribute("aria-selected")).toBe("true");
  expect(container.textContent).toContain("repo-review");

  const skillTab = container.querySelector<HTMLButtonElement>("#hub-kind-tab-skill")!;
  await act(async () => {
    skillTab.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
  });
  await settle();
  expect(container.querySelector("#hub-kind-tab-prompt")?.getAttribute("aria-selected")).toBe("true");
  expect(container.textContent).toContain("release-notes");
});

test("plan-before-apply previews foreign preservation, refreshes on stale 409, and requires explicit confirm", async () => {
  let applyAttempts = 0;
  let planCounter = 0;
  planHandler = () => {
    planCounter += 1;
    return json({
      planFingerprint: planCounter === 1 ? "fp_first_00001111" : "fp_second_22223333",
      items: [
        {
          itemId: "hub_mcp_1",
          clientId: "claude",
          profileId: "default",
          targetPath: "/home/user/.claude.json",
          targetKey: "postgres-mcp",
          previousState: "foreign",
          classifiedState: "foreign",
          action: "noop",
          reason: "foreign-entry-unowned",
          shadowedByPath: null,
          missingSecretRefs: [],
        },
        {
          itemId: "hub_mcp_1",
          clientId: "cursor",
          profileId: "default",
          targetPath: "/home/user/.cursor/mcp.json",
          targetKey: "postgres-mcp",
          previousState: null,
          classifiedState: "absent",
          action: "create",
          reason: "create-missing-entry",
          shadowedByPath: null,
          missingSecretRefs: [],
        },
      ],
    });
  };
  applyHandler = body => {
    applyAttempts += 1;
    if (applyAttempts === 1) {
      return json({ error: "plan fingerprint mismatch", code: "HUB_PLAN_FINGERPRINT_MISMATCH" }, 409);
    }
    return json({ ok: true, planFingerprint: String(body.planFingerprint), executed: [{ item: {
      itemId: "hub_mcp_1", clientId: "cursor", profileId: "default",
      targetPath: "/home/user/.cursor/mcp.json", targetKey: "postgres-mcp",
      previousState: null, classifiedState: "absent", action: "create",
      reason: "create-missing-entry", shadowedByPath: null, missingSecretRefs: [],
    } }], skipped: [] });
  };

  const { default: HubWorkspace } = await import("../src/pages/integrations/hub/HubWorkspace");
  await render(
    <HubWorkspace apiBase={apiBase} active kind="mcp" onKindChange={() => {}} onOpenImport={() => {}} />,
  );

  await act(async () => { buttonByText("Plan & enable…").click(); });
  await settle();

  expect(requests.some(r => r.url.endsWith("/api/hub/plan"))).toBe(true);
  expect(requests.some(r => r.url.endsWith("/api/hub/apply"))).toBe(false);

  const dialog = container.querySelector("dialog[open]")!;
  expect(dialog.textContent).toContain("never be overwritten silently");
  expect(dialog.textContent).toContain("fp_first_0000111");
  const applyButton = buttonByText("Apply confirmed plan", dialog);
  expect(dom.document.activeElement).not.toBe(applyButton);

  // First click hits 409 stale plan -> refreshes plan without silently applying second fingerprint.
  await act(async () => { applyButton.click(); });
  await settle();
  expect(dialog.textContent).toContain("Review the refreshed plan");
  expect(dialog.textContent).toContain("fp_second_222233");
  expect(requests.filter(r => r.url.endsWith("/api/hub/apply"))).toHaveLength(1);

  // Explicit second confirmation submits refreshed fingerprint.
  await act(async () => { buttonByText("Apply confirmed plan", dialog).click(); });
  await settle();
  const applies = requests.filter(r => r.url.endsWith("/api/hub/apply"));
  expect(applies).toHaveLength(2);
  expect((applies[1]!.body as { planFingerprint: string }).planFingerprint).toBe("fp_second_22223333");
  expect(container.querySelector("dialog[open]")).toBeNull();
});

test("copy share link copies secret-free ocx:// link and announces stripped secret count", async () => {
  const { default: HubWorkspace } = await import("../src/pages/integrations/hub/HubWorkspace");
  await render(
    <HubWorkspace apiBase={apiBase} active kind="mcp" onKindChange={() => {}} onOpenImport={() => {}} />,
  );

  await act(async () => { buttonByText("Copy share link").click(); });
  await settle();

  expect(copiedTexts).toEqual(["ocx://v1/import?data=eyJzY2hlbWEiOjF9"]);
  expect(container.textContent).toContain("2 secret value(s) stripped");
});

test("delete surfaces 409 blocking targets and client discovery previews read-only before disabled import", async () => {
  deleteHandler = () => json({
    error: "cannot delete",
    code: "HUB_ITEM_DELETE_BLOCKED",
    itemId: "hub_mcp_1",
    blockingTargets: [{ clientId: "codex", profileId: "default", desiredEnabled: true, state: "drifted" }],
  }, 409);

  const { default: HubWorkspace } = await import("../src/pages/integrations/hub/HubWorkspace");
  await render(
    <HubWorkspace apiBase={apiBase} active kind="mcp" onKindChange={() => {}} onOpenImport={() => {}} />,
  );

  await act(async () => { buttonByText("Delete…").click(); });
  await settle();
  const delDialog = container.querySelector("dialog[open]")!;
  const confirmDel = buttonByText("Delete item", delDialog);
  expect(dom.document.activeElement).not.toBe(confirmDel);
  await act(async () => { confirmDel.click(); });
  await settle();
  expect(delDialog.textContent).toContain("codex/default (drifted)");
  await act(async () => { buttonByText("Close", delDialog).click(); });
  await settle();

  // Client discovery runs dryRun=true first, then dryRun=false + enabled=false on confirm.
  await act(async () => { buttonByText("Discover from clients").click(); });
  await settle();
  const discoverDialog = container.querySelector("dialog[open]")!;
  expect(discoverDialog.textContent).toContain("sqlite-local");
  expect(discoverDialog.textContent).toContain("DB_TOKEN");
  const dryRunCalls = requests.filter(r => r.url.endsWith("/api/hub/import"));
  expect(dryRunCalls).toHaveLength(1);
  expect((dryRunCalls[0]!.body as { dryRun: boolean }).dryRun).toBe(true);

  await act(async () => { buttonByText("Import discovered items (disabled)", discoverDialog).click(); });
  await settle();
  const allImports = requests.filter(r => r.url.endsWith("/api/hub/import"));
  expect(allImports).toHaveLength(2);
  expect(allImports[1]!.body).toEqual({ dryRun: false, onCollision: "skip", enabled: false });
});

test("plan dialog redacts raw hubsec_* refs and blocks Apply when a recover target coexists with a writable target", async () => {
  const secretRef = "hubsec_abcdef0123456789abcdef0123456789";
  planHandler = () => json({
    planFingerprint: "fp_blocked_recover_9999",
    items: [
      {
        itemId: "hub_mcp_1",
        clientId: "codex",
        profileId: "default",
        targetPath: "/home/user/.codex/config.toml",
        targetKey: "postgres-mcp",
        previousState: "recovering",
        classifiedState: "recovering",
        action: "recover",
        reason: "recovery-pending",
        shadowedByPath: null,
        missingSecretRefs: [secretRef],
      },
      {
        itemId: "hub_mcp_1",
        clientId: "cursor",
        profileId: "default",
        targetPath: "/home/user/.cursor/mcp.json",
        targetKey: "postgres-mcp",
        previousState: null,
        classifiedState: "absent",
        action: "create",
        reason: "create-missing-entry",
        shadowedByPath: null,
        missingSecretRefs: [],
      },
    ],
  });

  const { default: HubWorkspace } = await import("../src/pages/integrations/hub/HubWorkspace");
  await render(
    <HubWorkspace apiBase={apiBase} active kind="mcp" onKindChange={() => {}} onOpenImport={() => {}} />,
  );

  await act(async () => { buttonByText("Plan & enable…").click(); });
  await settle();

  const dialog = container.querySelector("dialog[open]")!;
  expect(dialog.textContent).toContain("1 required secret reference(s) are missing");
  expect(dialog.textContent).toContain("target is recovering");
  expect(dialog.textContent).not.toContain(secretRef);
  expect(buttonByText("Apply confirmed plan", dialog).disabled).toBe(true);
});
