import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { HUB_IMPORT_HANDOFF_EVENT } from "../src/pages/integrations/hub/hub-handoff";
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
let previewHandler: (body: { link: string }) => Response;
let confirmHandler: (body: { fingerprint: string; onCollision: string }) => Response;
let discardHandler: () => Response;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function samplePreview(overrides: Record<string, unknown> = {}) {
  return {
    draftId: "draft_001",
    schema: 1,
    previewFingerprint: "preview_fp_abcdef0123456789",
    createdAtMs: 1700000000000,
    expiresAtMs: 1700000600000,
    items: [
      {
        kind: "mcp",
        name: "github-mcp",
        description: "GitHub API server",
        spec: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          cwd: "/opt/tools",
          env: ["GITHUB_TOKEN"],
          headers: ["X-Org-Id"],
        },
      },
      {
        kind: "mcp",
        name: "docs-http",
        description: null,
        spec: {
          url: "https://mcp.example.com/v1",
          headers: ["Authorization"],
        },
      },
    ],
    collisions: [
      {
        kind: "mcp",
        name: "github-mcp",
        description: "GitHub API server",
        sourceClient: null,
        sourcePath: null,
        status: "collision",
        collision: true,
        existingItemId: "hub_existing_1",
        secretEnvKeys: ["GITHUB_TOKEN"],
        secretHeaderKeys: ["X-Org-Id"],
        redactedSpec: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
        existingRedactedSpec: { command: "uvx", args: ["github-mcp"] },
        diff: [
          { field: "command", existing: "uvx", incoming: "npx" },
        ],
      },
    ],
    ...overrides,
  };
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

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  textarea.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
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
  apiBase = `http://ocx-import-test-${++mountCounter}.invalid`;
  previewHandler = () => json(samplePreview());
  confirmHandler = body => json({
    draftId: "draft_001",
    previewFingerprint: body.fingerprint,
    imported: [{ id: "hub_new_2" }],
    updated: body.onCollision === "overwrite" ? [{ id: "hub_existing_1" }] : [],
    skipped: body.onCollision === "skip" ? [{ id: "hub_existing_1" }] : [],
    desiredDefault: "off",
    draftCleared: true,
  });
  discardHandler = () => json({ ok: true, cleared: true, draftId: "draft_001" });

  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });

    if (url.endsWith("/api/hub/link/preview") && method === "POST") return previewHandler(body);
    if (url.endsWith("/api/hub/link/confirm") && method === "POST") return confirmHandler(body);
    if (url.endsWith("/api/hub/link/draft") && method === "DELETE") return discardHandler();
    if (url.includes("/api/hub/items") && method === "GET") return json({ schema: "ocx.hub-items/1", items: [] });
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

test("paste preview shows security review, collision diff, zero autofocus on confirm, and confirms with exact fingerprint", async () => {
  const confirmed: unknown[] = [];
  let closed = false;
  const { default: ImportPreviewDialog } = await import("../src/pages/integrations/hub/ImportPreviewDialog");
  await render(
    <ImportPreviewDialog
      apiBase={apiBase}
      onConfirmed={res => confirmed.push(res)}
      onClose={() => { closed = true; }}
    />,
  );

  const dialog = container.querySelector("dialog[open]")!;
  const confirmBtn = buttonByText("Confirm import (disabled)", dialog);
  expect(confirmBtn.disabled).toBe(true);
  expect(dom.document.activeElement).toBe(buttonByText("Close", dialog));

  const textarea = dialog.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    setTextareaValue(textarea, "ocx://v1/import?data=eyJzY2hlbWEiOjF9");
  });
  await act(async () => { buttonByText("Preview link", dialog).click(); });
  await settle();

  expect(requests.filter(r => r.url.endsWith("/api/hub/link/preview"))).toHaveLength(1);
  expect(requests.some(r => r.url.endsWith("/api/hub/link/confirm"))).toBe(false);

  expect(dialog.textContent).toContain("All items import disabled (desired=off)");
  expect(dialog.textContent).toContain("npx -y @modelcontextprotocol/server-github");
  expect(dialog.textContent).toContain("/opt/tools");
  expect(dialog.textContent).toContain("https://mcp.example.com/v1");
  expect(dialog.textContent).toContain("GITHUB_TOKEN");
  expect(dialog.textContent).toContain("X-Org-Id");
  expect(dialog.textContent).toContain("uvx");
  expect(dialog.textContent).toContain("preview_fp_abcde");

  // Confirm button is enabled only after preview and is never autofocused.
  const activeConfirmBtn = buttonByText("Confirm import (disabled)", dialog);
  expect(activeConfirmBtn.disabled).toBe(false);
  expect(dom.document.activeElement).not.toBe(activeConfirmBtn);

  // Switch collision policy using the shared Select combobox.
  const combo = dialog.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  await act(async () => { combo.click(); });
  const overwriteOption = [...dom.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    el => el.getAttribute("data-value") === "overwrite",
  )!;
  await act(async () => { overwriteOption.click(); });

  await act(async () => { activeConfirmBtn.click(); });
  await settle();

  const confirmCalls = requests.filter(r => r.url.endsWith("/api/hub/link/confirm"));
  expect(confirmCalls).toHaveLength(1);
  expect(confirmCalls[0]!.body).toEqual({
    fingerprint: "preview_fp_abcdef0123456789",
    onCollision: "overwrite",
  });
  expect(confirmed).toHaveLength(1);
  expect(closed).toBe(true);
});

test("cancel and Escape discard active draft via DELETE /api/hub/link/draft and focus trap wraps Tab", async () => {
  let closeCount = 0;
  const { default: ImportPreviewDialog } = await import("../src/pages/integrations/hub/ImportPreviewDialog");
  await render(
    <ImportPreviewDialog
      apiBase={apiBase}
      initialLink="ocx://v1/import?data=eyJzY2hlbWEiOjF9"
      onConfirmed={() => {}}
      onClose={() => { closeCount += 1; }}
    />,
  );

  const dialog = container.querySelector<HTMLDialogElement>("dialog[open]")!;
  const closeBtn = buttonByText("Close", dialog);
  const confirmBtn = buttonByText("Confirm import (disabled)", dialog);
  expect(dom.document.activeElement).toBe(closeBtn);

  // Shift+Tab from first focusable wraps to the last focusable button inside the dialog.
  await act(async () => {
    dialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
  });
  expect(dom.document.activeElement).toBe(confirmBtn);

  // Escape discards the active preview draft and closes.
  await act(async () => {
    dialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();

  expect(requests.filter(r => r.url.endsWith("/api/hub/link/draft") && r.method === "DELETE")).toHaveLength(1);
  expect(closeCount).toBe(1);
});

test("active draft 409 offers explicit discard before re-preview, and expired 410 clears stale preview", async () => {
  let previewAttempt = 0;
  previewHandler = () => {
    previewAttempt += 1;
    if (previewAttempt === 1) {
      return json({ error: "active draft exists", code: "HUB_LINK_DRAFT_ACTIVE" }, 409);
    }
    return json(samplePreview({ collisions: [] }));
  };
  confirmHandler = () => json({ error: "expired", code: "HUB_LINK_DRAFT_EXPIRED" }, 410);

  const { default: ImportPreviewDialog } = await import("../src/pages/integrations/hub/ImportPreviewDialog");
  await render(
    <ImportPreviewDialog
      apiBase={apiBase}
      initialLink="ocx://v1/import?data=eyJzY2hlbWEiOjF9"
      onConfirmed={() => {}}
      onClose={() => {}}
    />,
  );

  const dialog = container.querySelector("dialog[open]")!;
  expect(dialog.textContent).toContain("Another import draft is already active");
  await act(async () => { buttonByText("Discard existing draft", dialog).click(); });
  await settle();
  expect(requests.filter(r => r.url.endsWith("/api/hub/link/draft") && r.method === "DELETE")).toHaveLength(1);

  await act(async () => { buttonByText("Preview link", dialog).click(); });
  await settle();
  expect(dialog.textContent).toContain("github-mcp");

  await act(async () => { buttonByText("Confirm import (disabled)", dialog).click(); });
  await settle();
  expect(dialog.textContent).toContain("preview expired");
  expect(buttonByText("Confirm import (disabled)", dialog).disabled).toBe(true);
});

test("desktop handoff event opens ImportPreviewDialog inside Integrations in preview-only mode", async () => {
  const { default: Integrations } = await import("../src/pages/Integrations");
  await render(<Integrations apiBase={apiBase} />);

  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.CustomEvent(HUB_IMPORT_HANDOFF_EVENT, {
        detail: { link: "ocx://v1/import?data=eyJzY2hlbWEiOjF9" },
      }),
    );
  });
  await settle();

  expect(container.querySelector("#integrations-tab-hub")?.getAttribute("aria-selected")).toBe("true");
  const dialog = container.querySelector("dialog[open]")!;
  expect(dialog.textContent).toContain("github-mcp");
  expect(requests.some(r => r.url.endsWith("/api/hub/link/preview"))).toBe(true);
  expect(requests.some(r => r.url.endsWith("/api/hub/link/confirm"))).toBe(false);
});

test("hostile collision diff fails closed without leaking secrets, and skill content renders for review", async () => {
  const canarySecret = "super-secret-leak-canary-8812";
  previewHandler = () => json(samplePreview({
    collisions: [
      {
        kind: "mcp",
        name: "github-mcp",
        description: null,
        sourceClient: null,
        sourcePath: null,
        status: "collision",
        collision: true,
        existingItemId: "hub_existing_1",
        secretEnvKeys: ["GITHUB_TOKEN"],
        secretHeaderKeys: [],
        redactedSpec: { command: "npx" },
        existingRedactedSpec: { command: "uvx" },
        diff: [{ field: "env", existing: { GITHUB_TOKEN: canarySecret }, incoming: {} }],
      },
    ],
  }));

  const { default: ImportPreviewDialog } = await import("../src/pages/integrations/hub/ImportPreviewDialog");
  await render(
    <ImportPreviewDialog
      apiBase={apiBase}
      initialLink="ocx://v1/import?data=eyJzY2hlbWEiOjF9"
      onConfirmed={() => {}}
      onClose={() => {}}
    />,
  );

  const dialog = container.querySelector("dialog[open]")!;
  expect(dialog.textContent).not.toContain(canarySecret);
  expect(buttonByText("Confirm import (disabled)", dialog).disabled).toBe(true);
  await dom.unmount();

  previewHandler = () => json(samplePreview({
    items: [
      {
        kind: "skill",
        name: "security-audit",
        description: "Audit checklist",
        spec: { filename: "SKILL.md", content: "# Audit\nAlways review commands before confirming." },
      },
    ],
    collisions: [],
  }));
  await render(
    <ImportPreviewDialog
      apiBase={apiBase}
      initialLink="ocx://v1/import?data=eyJzY2hlbWEiOjF9"
      onConfirmed={() => {}}
      onClose={() => {}}
    />,
  );
  const skillDialog = container.querySelector("dialog[open]")!;
  expect(skillDialog.textContent).toContain("Always review commands before confirming.");
});

test("Escape on open collision policy Select closes only the listbox, and 404 draft resets preview", async () => {
  let closeCount = 0;
  confirmHandler = () => json({ error: "not found", code: "HUB_LINK_DRAFT_NOT_FOUND" }, 404);
  const { default: ImportPreviewDialog } = await import("../src/pages/integrations/hub/ImportPreviewDialog");
  await render(
    <ImportPreviewDialog
      apiBase={apiBase}
      initialLink="ocx://v1/import?data=eyJzY2hlbWEiOjF9"
      onConfirmed={() => {}}
      onClose={() => { closeCount += 1; }}
    />,
  );

  const dialog = container.querySelector<HTMLDialogElement>("dialog[open]")!;
  const combo = dialog.querySelector<HTMLButtonElement>('[role="combobox"]')!;
  await act(async () => { combo.click(); });
  expect(combo.getAttribute("aria-expanded")).toBe("true");

  // Escape on open combobox closes listbox only; dialog stays open and draft is NOT discarded.
  await act(async () => {
    combo.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  await settle();
  expect(combo.getAttribute("aria-expanded")).toBe("false");
  expect(closeCount).toBe(0);
  expect(requests.filter(r => r.url.endsWith("/api/hub/link/draft") && r.method === "DELETE")).toHaveLength(0);

  // 404 HUB_LINK_DRAFT_NOT_FOUND clears stale preview and re-exposes the paste form.
  await act(async () => { buttonByText("Confirm import (disabled)", dialog).click(); });
  await settle();
  expect(dialog.textContent).toContain("preview expired");
  expect(dialog.querySelector("textarea")).not.toBeNull();
  expect(buttonByText("Confirm import (disabled)", dialog).disabled).toBe(true);
});
