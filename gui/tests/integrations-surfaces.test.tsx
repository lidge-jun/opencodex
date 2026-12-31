import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";

/**
 * Mounted behavior for the Integrations surfaces.
 *
 * The adapter suite proves the wire contract and stops there, which let three
 * real defects ship green: a switch labelled Disable that sent an apply, a
 * restore control disabled for every row the server would actually have
 * accepted, and refusals that reached the user without the recovery
 * information the server took care to send. Each test here drives the real
 * component against a real fetch mock and asserts what the user sees or what
 * goes out on the wire.
 */

let dom: DomHarness;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;
type RecordedRequest = { url: string; method: string; body: unknown };

let requests: RecordedRequest[] = [];
/**
 * `useDataSurface` caches by key, and the key includes `apiBase`. Reusing one
 * base across tests replayed the previous test's response, so a fixture change
 * silently had no effect — several of these tests passed against stale data
 * before this counter existed.
 */
let mountCount = 0;
let apiBase = "";

type JournalRow = {
  opId: string;
  clientId: string;
  kind: string;
  at: string;
  configPath: string;
  snapshot: "none" | "stored" | "expired";
  undoable: boolean;
  deletable?: boolean;
};

let stateResponse: () => Response;
let advisorResponse: () => Response;
let journalRows: JournalRow[];
let putResponse: (request: RecordedRequest) => Response;
let codexRoutingResponse: () => Response;
let codexDesiredEnabled = true;
let deleteResponse: () => Response;
let recoverResponse: () => Response;
let previewResponse: (body: Record<string, unknown>, signal?: AbortSignal | null) => Response | Promise<Response>;
/**
 * The overview also reads Codex routing, API keys, Claude Code, Claude Desktop
 * and the Grok fence. Default answers keep every existing test's card grid
 * shaped the way it was written; flipping this makes all five fail so the
 * unknown path can be driven.
 */
let failExtraSources = false;
let lazycodexRoles: Record<string, unknown>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function status(overrides: Record<string, unknown> = {}) {
  return {
    clientId: "hermes",
    state: "current",
    installed: true,
    configPath: "/tmp/home/.hermes/config.yaml",
    snapshotCount: 1,
    retentionDegraded: false,
    ...overrides,
  };
}

function asideStatus(overrides: Record<string, unknown> = {}) {
  return status({ clientId: "aside", configPath: "/tmp/aside/profiles.json", ...overrides });
}

function previewPlan(operation: "apply" | "overwrite" | "disable" | "restore", overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    clientId: "hermes",
    operation,
    state: operation === "apply" ? "absent" : "current",
    foreignEdit: "none",
    changes: operation === "disable"
      ? [{ kind: "remove", path: "providers.opencodex" }, { kind: "snapshot", path: "$snapshot" }, { kind: "ownership", path: "$ownership" }, { kind: "journal", path: "$journal" }]
      : [{ kind: "replace", path: "providers.opencodex" }, { kind: "snapshot", path: "$snapshot" }, { kind: "ownership", path: "$ownership" }, { kind: "journal", path: "$journal" }],
    fingerprint: `p1:${({ apply: "1", overwrite: "2", disable: "3", restore: "4" } as const)[operation].repeat(32)}`,
    canApply: true,
    willChange: true,
    ...overrides,
  };
}

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#integrations/hermes", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch", "confirm"], createHost: true });
  testWindow = dom.window;
  container = dom.host;
  requests = [];
  journalRows = [];
  mountCount += 1;
  apiBase = `http://ocx-test-${mountCount}.invalid`;
  stateResponse = () => json(status());
  advisorResponse = () => json(null, 404);
  putResponse = () => json({ ok: true, clientId: "hermes", changed: true, state: "absent", message: "disabled" });
  codexRoutingResponse = () => json({ routingInjected: false, status: "native", recommendedCommand: null });
  codexDesiredEnabled = true;
  deleteResponse = () => json({ ok: true, clientId: "hermes", opId: "op-old", snapshotRemoved: true });
  recoverResponse = () => json({ ok: true, clientId: "hermes", changed: true, message: "settled" });
  previewResponse = body => {
    const clientId = body.clientId ?? "hermes";
    return json(previewPlan((body.operation as "apply" | "overwrite" | "disable") ?? "apply", {
      clientId,
      ...(clientId === "pi" ? { fingerprint: `p1:${"5".repeat(32)}` } : {}),
    }));
  };
  failExtraSources = false;
  lazycodexRoles = { lazycodex: { detected: false }, omoJsonc: null, roles: [] };
  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    const request = {
      url,
      method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(request);
    if (url.endsWith("/api/advisor/settings")) return advisorResponse();
    if (url.endsWith("/api/client-integrations/recover")) return recoverResponse();
    if (url.endsWith("/api/client-integrations/restore/preview")) return json(previewPlan("restore"));
    if (url.endsWith("/api/client-integrations/preview")) {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      return previewResponse(body, init?.signal);
    }
    if (url.includes("/journal") && method === "DELETE") return deleteResponse();
    if (url.includes("/journal")) return json({ operations: journalRows });
    if (url.includes("/api/startup-health")) {
      return failExtraSources
        ? json({ error: "nope" }, 500)
        : codexRoutingResponse();
    }
    if (url.includes("/api/keys")) {
      return failExtraSources ? json({ error: "nope" }, 500) : json({ keys: [] });
    }
    if (url.includes("/api/claude-desktop/status")) {
      return failExtraSources
        ? json({ error: "nope" }, 500)
        : json({ desiredEnabled: true, installed: true, observedKind: "standard", applied: false, stale: false, activeProfile: null, appliedAt: null });
    }
    if (method === "PUT" && url.endsWith("/api/native-integrations/codex")) {
      const body = init?.body ? JSON.parse(String(init.body)) as { enabled?: unknown } : {};
      codexDesiredEnabled = body.enabled === true;
      codexRoutingResponse = () => json({
        routingInjected: codexDesiredEnabled,
        status: "native",
        recommendedCommand: null,
      });
      return json({
        ok: true,
        clientId: "codex",
        changed: true,
        state: codexDesiredEnabled ? "current" : "absent",
        message: codexDesiredEnabled ? "enabled" : "disabled",
        desiredEnabled: codexDesiredEnabled,
      });
    }
    if (method === "GET" && url.includes("/api/native-integrations")) {
      return failExtraSources
        ? json({ error: "nope" }, 500)
        : json({ clients: [{
          clientId: "codex",
          state: codexDesiredEnabled ? "current" : "absent",
          installed: true,
          configPath: "/tmp/codex/config.toml",
          desiredEnabled: codexDesiredEnabled,
          disableBlocked: null,
        }, {
          clientId: "claude-desktop",
          state: "absent",
          installed: true,
          configPath: "/tmp/desktop",
          desiredEnabled: true,
          disableBlocked: null,
        }] });
    }
    if (url.includes("/api/claude-code")) {
      return failExtraSources ? json({ error: "nope" }, 500) : json({ enabled: false });
    }
    if (url.includes("/api/grok")) {
      return failExtraSources ? json({ error: "nope" }, 500) : json({ present: false, models: [] });
    }
    if (url.endsWith("/api/codex-agent-roles")) return json(lazycodexRoles);
    if (url.endsWith("/api/codex-agent-roles/auto-assign")) return stateResponse();
    if (url.endsWith("/api/injection-model")) return json({ efforts: ["low", "high"] });
    if (url.endsWith("/api/subagent-models")) return json({ available: ["gpt-5.6-sol"] });
    if (method === "PUT") return putResponse(request);
    if (url.includes("/restore")) return json({ ok: true, clientId: "hermes", changed: true, state: "current", message: "restored" });
    return stateResponse();
  }) as typeof fetch;
  dom.setFetch(mockFetch as typeof fetch);
  Object.defineProperty(testWindow, "fetch", { configurable: true, value: mockFetch });
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

async function mountClient(
  active = true,
  client: "hermes" | "dsh" | "kilo" | "droid" | "qoder" | "gemini-cli" = "hermes",
): Promise<void> {
  const [{ createRoot }, { LanguageProvider }, { default: FileIntegrationPage }] = await Promise.all([
    import("react-dom/client"),
    import("../src/i18n/provider"),
    import("../src/pages/integrations/FileIntegrationPage"),
  ]);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <FileIntegrationPage apiBase={apiBase} client={client} active={active} />
      </LanguageProvider>,
    );
  });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
}

function buttons(): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll("button")) as unknown as HTMLButtonElement[];
}

/**
 * The switch belonging to ONE card.
 *
 * `buttons()[0]` used to be the file client's switch because it was the only
 * card with one. The Codex card now renders too, so "the first switch" is
 * whichever card sorts first — a fact about layout, not about the client under
 * test.
 */
function switchFor(clientId: string): HTMLButtonElement | undefined {
  const card = container.querySelector(`[data-client="${clientId}"]`);
  if (!card) return undefined;
  return Array.from(card.querySelectorAll("button")).find(
    button => (button as HTMLButtonElement).className.includes("switch"),
  ) as HTMLButtonElement | undefined;
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return buttons().find(button => (button.textContent ?? "").trim() === text);
}

function toggleSwitch(): HTMLButtonElement {
  const found = buttons().find(button => button.className.includes("switch"));
  if (!found) throw new Error("integration switch not found");
  return found;
}

async function confirmDialog(label: string): Promise<void> {
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
  const dialog = container.querySelector("dialog[open]")!;
  const confirm = Array.from(dialog.querySelectorAll("button")).find(
    button => (button.textContent ?? "").trim() === label,
  ) as HTMLButtonElement;
  await act(async () => { confirm.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
}

test("a hostile preview fails closed without leaking payload data into the page", async () => {
  const canary = "private-preview-canary-9f31";
  stateResponse = () => json(status({ state: "absent" }));
  previewResponse = body => json({
    ...previewPlan("apply", { clientId: body.clientId ?? "hermes" }),
    rawValue: canary,
    message: canary,
  });
  await mountClient();
  await act(async () => { toggleSwitch().click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 20)); });

  expect(container.textContent).toContain("The change plan could not be loaded. Nothing was changed.");
  expect(container.textContent).not.toContain(canary);
  expect(requests.some(request => request.method === "PUT")).toBe(false);
});

test("closing a loading preview aborts it and fences a late response", async () => {
  stateResponse = () => json(status({ state: "absent" }));
  let previewSignal: AbortSignal | null | undefined;
  let resolvePreview: ((response: Response) => void) | undefined;
  previewResponse = (_body, signal) => {
    previewSignal = signal;
    return new Promise<Response>(resolve => { resolvePreview = resolve; });
  };
  await mountClient();
  await act(async () => { toggleSwitch().click(); });
  const dialog = container.querySelector("dialog[open]")!;
  const close = Array.from(dialog.querySelectorAll("button")).find(button => button.textContent?.trim() === "Close") as HTMLButtonElement;
  expect(close.disabled).toBe(false);
  await act(async () => { close.click(); });
  expect(previewSignal?.aborted).toBe(true);
  expect(container.querySelector("dialog[open]")).toBeNull();

  await act(async () => {
    resolvePreview!(json(previewPlan("apply")));
    await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0));
  });
  expect(container.querySelector("dialog[open]")).toBeNull();
  expect(container.textContent).not.toContain("Server change plan");
});

test("the overwrite button mutates nothing until the dialog is confirmed", async () => {
  stateResponse = () => json(status({ state: "conflict", reason: "unowned-key" }));
  await mountClient();

  await act(async () => { buttonByText("Replace")!.click(); });
  // Opening the dialog is not the operation.
  expect(requests.some(request => request.method === "PUT")).toBe(false);

  // The dialog names the file the user is about to lose a block from, and says
  // the change is recoverable.
  const dialog = container.querySelector(".integration-consequence-dialog")!;
  expect(dialog.textContent).toContain("/tmp/home/.hermes/config.yaml");
  expect(dialog.textContent).toContain("rollback list");

  const confirm = Array.from(dialog.querySelectorAll("button")).find(
    button => (button.textContent ?? "").trim() === "Replace",
  ) as HTMLButtonElement;
  await act(async () => { confirm.click(); });

  const put = requests.find(request => request.method === "PUT");
  expect(put?.body).toEqual({ enabled: true, overwriteConflict: true, operation: "overwrite", planFingerprint: previewPlan("overwrite").fingerprint });
});

async function mountOverview(): Promise<void> {
  const [{ createRoot }, { LanguageProvider }, { default: IntegrationsOverview }] = await Promise.all([
    import("react-dom/client"),
    import("../src/i18n/provider"),
    import("../src/pages/integrations/IntegrationsOverview"),
  ]);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <IntegrationsOverview apiBase={apiBase} active />
      </LanguageProvider>,
    );
  });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
}

test("bulk confirmation is disabled when every planned target is refused", async () => {
  stateResponse = () => json({ clients: [status()] });
  previewResponse = body => json(previewPlan("disable", {
    clientId: body.clientId,
    canApply: false,
    willChange: false,
    changes: [],
    refusalReason: "unsafe",
  }));
  await mountOverview();
  await act(async () => { buttonByText("Disable all…")!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });

  expect(buttonByText("Disable all")?.disabled).toBe(true);
  expect(requests.filter(request => request.method === "PUT")).toHaveLength(0);
});

test("bulk stale plans require reconfirmation without repeating completed disables", async () => {
  const applied = new Set(["hermes", "pi", "dsh"]);
  stateResponse = () => json({ clients: [
    status({ clientId: "hermes", state: applied.has("hermes") ? "current" : "absent" }),
    status({ clientId: "pi", configPath: "/tmp/pi.json", state: applied.has("pi") ? "current" : "absent" }),
    status({ clientId: "dsh", configPath: "/tmp/dsh.yaml", state: applied.has("dsh") ? "current" : "absent" }),
  ] });
  previewResponse = body => json(previewPlan("disable", {
    clientId: body.clientId,
    fingerprint: `p1:${body.clientId === "pi" ? "5".repeat(32) : body.clientId === "dsh" ? "6".repeat(32) : "3".repeat(32)}`,
    ...(body.clientId === "dsh" ? { canApply: false, willChange: false, changes: [], refusalReason: "unsafe" } : {}),
  }));
  let piAttempts = 0;
  putResponse = request => {
    const clientId = request.url.split("/").pop()!;
    if (clientId === "pi" && piAttempts++ === 0) {
      return json({
        code: "integration_preview_stale",
        plan: previewPlan("disable", { clientId: "pi", fingerprint: `p1:${"9".repeat(32)}` }),
      }, 409);
    }
    applied.delete(clientId);
    return json({ ok: true, clientId, changed: true, state: "absent", message: "disabled" });
  };

  await mountOverview();
  await act(async () => { buttonByText("Disable all…")!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 30)); });
  await act(async () => { buttonByText("Disable all")!.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 40)); });

  expect(container.textContent).toContain("Review the updated plan");
  expect(requests.filter(request => request.method === "PUT" && request.url.endsWith("/hermes"))).toHaveLength(1);
  expect(requests.filter(request => request.method === "PUT" && request.url.endsWith("/pi"))).toHaveLength(1);
  expect(requests.filter(request => request.method === "PUT" && request.url.endsWith("/dsh"))).toHaveLength(0);

  const staleDialog = container.querySelector("dialog")!;
  const reconfirm = Array.from(staleDialog.querySelectorAll("button")).find(
    button => (button.textContent ?? "").trim() === "Disable all",
  ) as HTMLButtonElement;
  const close = Array.from(staleDialog.querySelectorAll("button")).find(
    button => (button.textContent ?? "").trim() === "Close",
  ) as HTMLButtonElement;
  expect(staleDialog.getAttribute("aria-busy")).toBe("false");
  expect(reconfirm.disabled).toBe(false);
  expect(close.disabled).toBe(false);

  await act(async () => { reconfirm.click(); });
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 40)); });
  const hermesPuts = requests.filter(request => request.method === "PUT" && request.url.endsWith("/hermes"));
  const piPuts = requests.filter(request => request.method === "PUT" && request.url.endsWith("/pi"));
  expect(hermesPuts).toHaveLength(1);
  expect(piPuts).toHaveLength(2);
  expect(piPuts[1]?.body).toEqual({ enabled: false, operation: "disable", planFingerprint: `p1:${"9".repeat(32)}` });
  expect(container.querySelector("dialog")).toBeNull();
  expect(container.textContent).toContain("dsh");
});

test("Apply all keeps each role's omo.jsonc warning until its mirror succeeds", async () => {
  const roles = ["alpha", "beta", "delta", "gamma"].map(role => ({ role, model: "old", effort: "high", omoJsoncModel: "old" }));
  lazycodexRoles = { lazycodex: { detected: true }, roles, omoJsonc: { state: "present" } };
  stateResponse = () => json({
    sizingModel: "sizer",
    proposals: roles.map(row => ({ ...row, status: "proposed", proposedModel: "new", proposedEffort: "low" })),
  });
  const outcomes = ["invalid", "write_failed", "skipped_comments", "written", "written", "invalid", "invalid", "written"];
  const before = { model: "old", effort: "high" };
  const change = { role: "alpha", path: "alpha.toml", before, after: { model: "new", effort: "low" } };
  const historyFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/history")) return json({ points: [{ batch: "one", at: "2026-01-01", changes: [change] }] });
    if (url.endsWith("/history/restore/preview")) return json({
      batch: "one", fingerprint: "preview", canApply: true, omoJsonc: { status: "change" },
      roles: [{ ...change, current: change.after, target: before, status: "change" },
        { role: "delta", path: "delta.toml", current: change.after, target: change.after, status: "unchanged" }],
    });
    if (url.endsWith("/history/restore")) {
      Object.assign(roles[0]!, before);
      return json({ ok: true, restores: "one" });
    }
    return historyFetch(input, init);
  }) as typeof fetch;
  putResponse = request => {
    const row = roles.find(r => request.url.endsWith("/" + r.role))!;
    const status = outcomes.shift();
    Object.assign(row, request.body);
    if (status === "written") row.omoJsoncModel = "new";
    return json({ batch: "batch-one", omoJsonc: { status } });
  };
  const { default: History } = await import("../src/pages/integrations/OmoHistory");
  const [{ createRoot }, { LanguageProvider }, { default: RoleModels }] = await Promise.all([
    import("react-dom/client"), import("../src/i18n/provider"), import("../src/pages/integrations/LazyCodexRoleModels"),
  ]);
  await act(async () => {
    root = createRoot(container);
    root.render(<LanguageProvider><RoleModels apiBase={apiBase} active />
      <History apiBase={apiBase} active rows={[]} loading={false} failed={false} refresh={() => {}} onDelete={() => {}} /></LanguageProvider>);
  });
  await act(async () => { buttonByText("Auto-assign")!.click(); });
  await act(async () => { buttonByText("Apply all")!.click(); });
  const writes = () => requests.filter(request => request.method === "PUT");
  expect(writes().map(request => request.url.split("/").pop())).toEqual(["alpha", "beta", "delta", "gamma"]);
  expect(writes()[3]!.body).toEqual({ model: "new", effort: "low", batch: "batch-one" });
  expect(container.textContent).toContain("[codex].agents.alpha");
  expect(container.textContent).toContain("beta now runs on new · low, but omo.jsonc could not be written.");
  await act(async () => { buttons().find(button => button.textContent === "Retry omo.jsonc" && button.closest("tr")?.textContent?.includes("beta"))!.click(); });
  expect(writes().at(-1)!.url).toBe(apiBase + "/api/codex-agent-roles/beta");
  expect(container.textContent).toContain("delta now runs on new · low, but omo.jsonc could not be written.");
  expect(container.textContent).not.toContain("beta now runs on new · low, but omo.jsonc could not be written.");
  expect(container.textContent).toContain("[codex].agents.alpha");
  const alpha = () => container.querySelector("tbody tr")!;
  async function pick(index: number, label: string) {
    await act(async () => alpha().querySelectorAll<HTMLButtonElement>('[role="combobox"]')[index]!.click());
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.trim() === label);
    await act(async () => option!.click());
    await act(async () => alpha().querySelector<HTMLButtonElement>("button.btn-primary")!.click());
  }
  await pick(1, "Inherit effort");
  await pick(0, "gpt-5.6-sol");
  expect(writes().at(-1)!.body).toEqual({ model: "gpt-5.6-sol", effort: null });
  expect(container.textContent).toContain("[codex].agents.alpha");
  await act(async () => buttonByText("Restore this point…")!.click());
  await act(async () => buttonByText("Restore")!.click());
  expect(container.textContent).not.toContain("[codex].agents.alpha");
  expect(alpha().textContent).toContain("old · high");
  expect(alpha().textContent).not.toContain("Retry omo.jsonc");
  expect(container.textContent).toContain("delta now runs on new · low");
  await pick(0, "gpt-5.6-sol");
  expect(writes().at(-1)!.body).toEqual({ model: "gpt-5.6-sol" });
});
