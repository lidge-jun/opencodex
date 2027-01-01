import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { installDom, type DomHarnessWithHost } from "./helpers/dom-harness";

type RecordedRequest = { url: string; method: string; body: unknown };
type PreviewRequest = { clientId: string; operation: "apply" | "overwrite" | "disable" };

let dom: DomHarnessWithHost;
let container: HTMLElement;
let requests: RecordedRequest[];
let mountCount = 0;
let apiBase: string;
let stateResponse: (request: RecordedRequest) => Response;
let putResponse: (request: RecordedRequest) => Response;
let orcaRoute: (request: RecordedRequest) => Response | Promise<Response>;
let previewResponse: (body: PreviewRequest, signal?: AbortSignal | null) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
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

function previewPlan(operation: "apply" | "overwrite" | "disable" | "restore", overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    clientId: "hermes",
    operation,
    state: operation === "apply" ? "absent" : "current",
    foreignEdit: "none",
    changes: [
      { kind: operation === "disable" ? "remove" : "replace", path: "providers.opencodex" },
      { kind: "snapshot", path: "$snapshot" }, { kind: "ownership", path: "$ownership" }, { kind: "journal", path: "$journal" },
    ],
    fingerprint: `p1:${({ apply: "1", overwrite: "2", disable: "3", restore: "4" } as const)[operation].repeat(32)}`,
    canApply: true,
    willChange: true,
    ...overrides,
  };
}

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#integrations/hermes", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch", "confirm"], createHost: true });
  container = dom.host;
  requests = [];
  // Each mount needs a separate useDataSurface cache.
  apiBase = `http://ocx-test-${++mountCount}.invalid`;
  stateResponse = () => json(status());
  orcaRoute = () => json({}, 404);
  putResponse = () => json({ ok: true, clientId: "hermes", changed: true, state: "absent", message: "disabled" });
  previewResponse = body => json(previewPlan(body.operation, { clientId: body.clientId }));
  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const request = { url, method, body };
    requests.push(request);
    if (url.endsWith("/api/orca/route")) return orcaRoute(request);
    if (url.endsWith("/api/client-integrations/preview")) return previewResponse(body, init?.signal);
    if (method === "PUT") return putResponse(request);
    if (url.includes("/journal")) return json({ operations: [] });
    if (url.includes("/api/startup-health")) return json({ routingInjected: false, status: "native", recommendedCommand: null });
    if (url.includes("/api/keys")) return json({ keys: [] });
    if (url.includes("/api/claude-desktop/status")) {
      return json({ desiredEnabled: true, installed: true, observedKind: "standard", applied: false, stale: false, activeProfile: null, appliedAt: null });
    }
    if (url.includes("/api/native-integrations")) {
      const defaults = { installed: true, desiredEnabled: true, disableBlocked: null };
      return json({ clients: [
        { ...defaults, clientId: "codex", state: "current", configPath: "/tmp/codex/config.toml" },
        { ...defaults, clientId: "claude-desktop", state: "absent", configPath: "/tmp/desktop" },
      ] });
    }
    if (url.includes("/api/claude-code")) return json({ enabled: false });
    if (url.includes("/api/grok")) return json({ present: false, models: [] });
    return stateResponse(request);
  }) as typeof fetch, true);
});

afterEach(() => dom.teardown());

async function render(page: ReactNode) {
  const { LanguageProvider } = await import("../src/i18n/provider");
  await dom.mount(<LanguageProvider>{page}</LanguageProvider>);
}

async function mountClient() {
  const { default: FileIntegrationPage } = await import("../src/pages/integrations/FileIntegrationPage");
  await render(<FileIntegrationPage apiBase={apiBase} client="hermes" active />);
  await settle();
}

function settle() {
  return act(async () => { await dom.window.happyDOM.waitUntilComplete(); });
}

function switchIn(view: HTMLElement) {
  return view.querySelector<HTMLButtonElement>('[role="switch"]');
}

function buttonByText(text: string, view: ParentNode = container) {
  const button = [...view.querySelectorAll("button")].find(item => item.textContent?.trim() === text);
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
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
  await act(async () => { switchIn(container)!.click(); });
  await settle();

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
  await act(async () => { switchIn(container)!.click(); });
  const dialog = container.querySelector("dialog[open]")!;
  const close = buttonByText("Close", dialog);
  expect(close.disabled).toBe(false);
  await act(async () => { close.click(); });
  expect(previewSignal?.aborted).toBe(true);
  expect(container.querySelector("dialog[open]")).toBeNull();

  await act(async () => {
    resolvePreview!(json(previewPlan("apply")));
    await dom.window.happyDOM.waitUntilComplete();
  });
  expect(container.querySelector("dialog[open]")).toBeNull();
  expect(container.textContent).not.toContain("Server change plan");
});

test("the overwrite button mutates nothing until the dialog is confirmed", async () => {
  stateResponse = () => json(status({ state: "conflict", reason: "unowned-key" }));
  await mountClient();

  await act(async () => { buttonByText("Replace").click(); });
  // Opening the dialog is not the operation.
  expect(requests.some(request => request.method === "PUT")).toBe(false);

  // The dialog names the file the user is about to lose a block from, and says
  // the change is recoverable.
  const dialog = container.querySelector(".integration-consequence-dialog")!;
  expect(dialog.textContent).toContain("/tmp/home/.hermes/config.yaml");
  expect(dialog.textContent).toContain("rollback list");

  const confirm = buttonByText("Replace", dialog);
  await act(async () => { confirm.click(); });

  const put = requests.find(request => request.method === "PUT");
  expect(put?.body).toEqual({ enabled: true, overwriteConflict: true, operation: "overwrite", planFingerprint: previewPlan("overwrite").fingerprint });
});

async function mountOverview() {
  const { default: IntegrationsOverview } = await import("../src/pages/integrations/IntegrationsOverview");
  await render(<IntegrationsOverview apiBase={apiBase} active />);
  await settle();
}

async function mountOrca() {
  dom.window.history.replaceState(null, "", "#integrations");
  stateResponse = () => json({ clients: [] });
  const { default: Integrations } = await import("../src/pages/Integrations");
  await render(<Integrations apiBase={apiBase} />);
  return container.querySelector<HTMLElement>('[data-client="orca"]')!;
}

async function openOrcaTab(card: HTMLElement) {
  await act(async () => {
    buttonByText("Orca", card).click();
    await dom.window.happyDOM.waitUntilComplete();
  });
  return container.querySelector<HTMLElement>("#integrations-panel-orca")!;
}

function expectSharedOrcaSettings(card: HTMLElement) {
  expect(card.textContent).toContain("Shares Codex settings");
  expect(card.querySelector('[role="alert"], [role="switch"]')).toBeNull();
  expect(card.textContent).not.toContain("Retry");
  expect(card.textContent).not.toContain("Launch Orca");
}

test("Orca waits for an older server's 404 before reporting shared Codex settings", async () => {
  const read = Promise.withResolvers<Response>();
  orcaRoute = () => read.promise;
  const card = await mountOrca();
  expect(card.textContent).toContain("Checking…");
  expect(card.textContent).not.toContain("Shares Codex settings");
  expect(switchIn(card)).toBeNull();
  await act(async () => read.resolve(json({}, 404)));
  expectSharedOrcaSettings(card);
});

test("Orca shares Codex settings when the server explicitly reports an unsupported launcher", async () => {
  orcaRoute = () => json({ supported: false });
  expectSharedOrcaSettings(await mountOrca());
});

test("Orca retries failed reads in both views without launching or writing cached settings", async () => {
  orcaRoute = () => json({}, 503);
  async function retry(view: HTMLElement, enabled: boolean) {
    expect(view.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t confirm the Orca settings");
    expect(switchIn(view)).toBeNull();
    expect(view.textContent).not.toContain("Shares Codex settings");
    expect(view.textContent).not.toContain("Launch Orca");
    orcaRoute = () => json({ supported: true, enabled });
    await act(async () => buttonByText("Retry", view).click());
    expect(view.querySelector('[role="alert"]')).toBeNull();
    expect(switchIn(view)?.getAttribute("aria-checked")).toBe(String(enabled));
  }
  const card = await mountOrca();
  await retry(card, false);
  orcaRoute = () => json({ supported: true, enabled: "invalid" });
  await retry(await openOrcaTab(card), true);
  expect(requests.filter(r => r.method !== "GET")).toEqual([]);
});

test("a late Orca overview reply cannot replace the newer preference saved in the tab", async () => {
  const initialRead = Promise.withResolvers<Response>();
  orcaRoute = () => initialRead.promise;
  const card = await mountOrca();
  expect(switchIn(card)).toBeNull();
  const first = Promise.withResolvers<Response>();
  let enabled = false;
  orcaRoute = request => {
    if (request.method === "PUT") {
      enabled = (request.body as { enabled: boolean }).enabled;
      if (enabled) return first.promise;
    }
    return json({ supported: true, enabled });
  };
  await act(async () => initialRead.resolve(json({ supported: true, enabled })));
  await act(async () => switchIn(card)!.click());
  const panel = await openOrcaTab(card);
  const toggle = switchIn(panel)!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle.click());
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  const beforeReply = requests.length;
  await act(async () => first.resolve(json({ supported: true, enabled: true })));
  expect(requests.slice(beforeReply).some(r => r.method === "GET" && r.url.endsWith("/api/orca/route"))).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(requests.filter(r => r.method === "PUT").map(r => r.body)).toEqual([{ enabled: true }, { enabled: false }]);
});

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
  await act(async () => { buttonByText("Disable all…").click(); });
  await settle();

  expect(buttonByText("Disable all").disabled).toBe(true);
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
  await act(async () => { buttonByText("Disable all…").click(); });
  await settle();
  await act(async () => { buttonByText("Disable all").click(); });
  await settle();

  expect(container.textContent).toContain("Review the updated plan");
  expect(requests.filter(request => request.method === "PUT" && request.url.endsWith("/hermes"))).toHaveLength(1);
  expect(requests.filter(request => request.method === "PUT" && request.url.endsWith("/pi"))).toHaveLength(1);
  expect(requests.filter(request => request.method === "PUT" && request.url.endsWith("/dsh"))).toHaveLength(0);

  const staleDialog = container.querySelector("dialog")!;
  const reconfirm = buttonByText("Disable all", staleDialog);
  const close = buttonByText("Close", staleDialog);
  expect(staleDialog.getAttribute("aria-busy")).toBe("false");
  expect(reconfirm.disabled).toBe(false);
  expect(close.disabled).toBe(false);

  await act(async () => { reconfirm.click(); });
  await settle();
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
  const outcomes = ["invalid", "write_failed", "skipped_comments", "written", "written", "invalid", "invalid", "written"];
  const before = { model: "old", effort: "high" };
  const change = { role: "alpha", path: "alpha.toml", before, after: { model: "new", effort: "low" } };
  stateResponse = ({ url }) => {
    if (url.endsWith("/api/codex-agent-roles")) return json({ lazycodex: { detected: true }, roles, omoJsonc: { state: "present" } });
    if (url.endsWith("/api/codex-agent-roles/auto-assign")) return json({
      sizingModel: "sizer",
      proposals: roles.map(row => ({ ...row, status: "proposed", proposedModel: "new", proposedEffort: "low" })),
    });
    if (url.endsWith("/api/injection-model")) return json({ efforts: ["low", "high"] });
    if (url.endsWith("/api/subagent-models")) return json({ available: ["gpt-5.6-sol"] });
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
    return json({}, 404);
  };
  putResponse = request => {
    const row = roles.find(r => request.url.endsWith("/" + r.role))!;
    const status = outcomes.shift();
    Object.assign(row, request.body);
    if (status === "written") row.omoJsoncModel = "new";
    return json({ batch: "batch-one", omoJsonc: { status } });
  };
  const { default: History } = await import("../src/pages/integrations/OmoHistory");
  const { default: RoleModels } = await import("../src/pages/integrations/LazyCodexRoleModels");
  await render(<>
    <RoleModels apiBase={apiBase} active />
    <History apiBase={apiBase} active rows={[]} loading={false} failed={false} refresh={() => {}} onDelete={() => {}} />
  </>);
  await act(async () => { buttonByText("Auto-assign").click(); });
  await act(async () => { buttonByText("Apply all").click(); });
  const writes = () => requests.filter(request => request.method === "PUT");
  expect(writes().map(request => request.url.split("/").pop())).toEqual(["alpha", "beta", "delta", "gamma"]);
  expect(writes()[3]!.body).toEqual({ model: "new", effort: "low", batch: "batch-one" });
  expect(container.textContent).toContain("[codex].agents.alpha");
  expect(container.textContent).toContain("beta now runs on new · low, but omo.jsonc could not be written.");
  const retryBeta = [...container.querySelectorAll("button")].find(
    button => button.textContent === "Retry omo.jsonc" && button.closest("tr")?.textContent?.includes("beta"),
  );
  await act(async () => retryBeta!.click());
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
  await act(async () => buttonByText("Restore this point…").click());
  await act(async () => buttonByText("Restore").click());
  expect(container.textContent).not.toContain("[codex].agents.alpha");
  expect(alpha().textContent).toContain("old · high");
  expect(alpha().textContent).not.toContain("Retry omo.jsonc");
  expect(container.textContent).toContain("delta now runs on new · low");
  await pick(0, "gpt-5.6-sol");
  expect(writes().at(-1)!.body).toEqual({ model: "gpt-5.6-sol" });
});
