import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import { interpolate, type TFn } from "../src/i18n/shared";
import AddProviderModal from "../src/components/AddProviderModal";
import type { CatalogTier } from "../src/components/provider-catalog/provider-presets";
import { buildAddModalAccountRows } from "../src/pages/providers-page-utils";
import { oauthLabel, type ProvidersConfig } from "../src/pages/providers-shared";
import { selectValue } from "./helpers/custom-select";

/**
 * Subscription CLI / ACP providers (`antigravity-acp`, `claude-cli`, `mistral-vibe-acp`,
 * `step-cli`, `cursor-acp`) live in the first `ACP / SDK` tab — never leaking into `Free API`
 * or `Paid API` — with unified `Manage` + `+ Add account` actions, a 1-time transparent
 * delegation notice banner, and their per-provider subscription warning before Add.
 */

const PRESETS = [
  { id: "claude-cli", label: "Claude Code CLI (subscription)", adapter: "claude-cli", baseUrl: "https://api.anthropic.com", auth: "key", keyOptional: true, defaultModel: "claude-sonnet-5", note: "Runs Claude subscription traffic through the official CLI." },
  { id: "antigravity-acp", label: "Antigravity CLI (ACP, local)", adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", auth: "key", keyOptional: true, defaultModel: "gemini-3.8-flash", note: "Drives the official Antigravity CLI." },
  { id: "step-cli", label: "StepCode CLI (subscription)", adapter: "step-cli", baseUrl: "https://api.stepfun.com/step_plan", auth: "key", keyOptional: true, defaultModel: "step-5-preview" },
  { id: "cursor-acp", label: "Cursor CLI (ACP)", adapter: "cursor-acp", baseUrl: "https://cursor.com/cli", auth: "key", keyOptional: true, defaultModel: "auto" },
  { id: "mistral-vibe-acp", label: "Mistral Vibe (ACP, local)", adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", auth: "key", keyOptional: true },
  { id: "anthropic-apikey", label: "Anthropic (API key)", adapter: "anthropic", baseUrl: "https://api.anthropic.com", auth: "key", defaultModel: "claude-sonnet-5" },
  { id: "xai", label: "xAI Grok", adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", auth: "oauth", oauthProvider: "xai" },
  { id: "keyless", label: "Keyless Free", adapter: "openai-chat", baseUrl: "https://api.example.com/v1", auth: "key", keyOptional: true },
  { id: "ollama", label: "Ollama (local)", adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", auth: "local" },
  { id: "google-vertex", label: "Google Vertex AI", adapter: "google", baseUrl: "https://aiplatform.googleapis.com", auth: "key", defaultModel: "gemini-3-pro" },
];

const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof globals)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;
let originalFetch: typeof globalThis.fetch;
let posted: Array<Record<string, unknown>>;
let added: string[];

beforeEach(() => {
  previous = Object.fromEntries(globals.map(k => [k, Reflect.get(globalThis, k)])) as typeof previous;
  originalFetch = globalThis.fetch;
  posted = [];
  added = [];
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/provider-presets") return Response.json({ providers: PRESETS });
      if (url.pathname === "/api/oauth/providers") return Response.json({ providers: [] });
      if (url.pathname === "/api/usage") return Response.json({ providers: [] });
      if (url.pathname === "/api/providers" && init?.method === "POST") {
        posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Response.json({ ok: true });
      }
      return Response.json({});
    },
  });
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.appendChild(host as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  }
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: originalFetch });
  await win.happyDOM?.close?.();
});

async function mount(
  initialTier: CatalogTier,
  extras: Partial<Parameters<typeof AddProviderModal>[0]> = {},
) {
  const { createRoot } = await import("react-dom/client");
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <AddProviderModal apiBase="" existingNames={[]} initialTier={initialTier} onClose={() => {}} onAdded={name => { added.push(name); }} {...extras} />
      </LanguageProvider>,
    );
  });
  await act(async () => { await new Promise(r => setTimeout(r, 60)); });
}

function rowsText(): string {
  return win.document.querySelector(".provider-catalog-rows")?.textContent ?? "";
}

function warning() {
  return win.document.querySelector("[data-subscription-cli-warning]");
}

function acpRow(id: string): HTMLElement {
  const row = win.document.querySelector(`[data-acp-provider="${id}"]`) as unknown as HTMLElement | null;
  expect(row).not.toBeNull();
  return row!;
}

function acpAction(id: string, label: string): HTMLButtonElement {
  const button = [...acpRow(id).querySelectorAll("button")]
    .find(el => el.textContent === label) as unknown as HTMLButtonElement | undefined;
  expect(button).toBeDefined();
  return button!;
}

test("AddProviderModal renders the exact 5-tab order with Local at the end", async () => {
  await mount("acp");
  const tabLabels = [...win.document.querySelectorAll('[role="tab"]')].map(el => el.textContent);
  expect(tabLabels).toEqual(["ACP / SDK", "Accounts", "Free API", "Paid API", "Local"]);
});

test("all 5 ACP / subscription-CLI presets live in ACP / SDK and never leak into Free API or Paid API", async () => {
  await mount("free");
  expect(rowsText()).toContain("Keyless Free");
  for (const label of ["Claude Code CLI", "StepCode CLI", "Antigravity CLI", "Cursor CLI (ACP)", "Mistral Vibe"]) {
    expect(rowsText()).not.toContain(label);
  }

  await mount("paid");
  for (const label of ["Claude Code CLI", "StepCode CLI", "Antigravity CLI", "Cursor CLI (ACP)", "Mistral Vibe", "xAI Grok"]) {
    expect(rowsText()).not.toContain(label);
  }

  await mount("acp");
  for (const label of ["Claude Code CLI (subscription)", "StepCode CLI (subscription)", "Antigravity CLI (ACP, local)", "Cursor CLI (ACP)", "Mistral Vibe (ACP, local)"]) {
    expect(rowsText()).toContain(label);
  }
  expect(rowsText()).not.toContain("Keyless Free");
  expect(rowsText()).not.toContain("Ollama");
});

test("ACP / SDK shows unified Manage + Add account actions, routes configured agy-acp (including custom-named) and shows inline CLI sign-in guide for all configured single-CLI rows", async () => {
  const managed: string[] = [];
  const logins: Array<[string, boolean | undefined]> = [];
  await mount("acp", {
    existingNames: ["my-agy", "claude-cli", "step-cli", "cursor-acp", "mistral-vibe-acp"],
    existingProviders: {
      "my-agy": { adapter: "agy-acp" },
      "claude-cli": { adapter: "claude-cli" },
      "step-cli": { adapter: "step-cli" },
      "cursor-acp": { adapter: "cursor-acp" },
      "mistral-vibe-acp": { adapter: "vibe-acp" },
    },
    onAccountManage: id => managed.push(id),
    onAccountLogin: (id, add) => logins.push([id, add]),
  });

  for (const id of ["antigravity-acp", "claude-cli", "cursor-acp", "mistral-vibe-acp", "step-cli"]) {
    const manageBtn = acpAction(id, "Manage");
    const addBtn = acpAction(id, "+ Add account");
    expect(manageBtn.getAttribute("aria-label")).toContain("Manage ");
    expect(addBtn.getAttribute("aria-label")).toContain("Add account for ");
  }

  // Custom-named agy-acp resolves through existingProviders and invokes workspace Manage/Add account.
  await act(async () => { acpAction("antigravity-acp", "Manage").click(); });
  await act(async () => { acpAction("antigravity-acp", "+ Add account").click(); });
  expect(managed).toEqual(["my-agy"]);
  expect(logins).toEqual([["my-agy", true]]);

  // Configured single-CLI ACP rows reveal actionable local CLI sign-in instructions naming each vendor command.
  for (const [id, cliName, loginCmd] of [
    ["claude-cli", "Claude Code CLI", "claude auth login"],
    ["step-cli", "StepCode CLI", "step login"],
    ["cursor-acp", "Cursor CLI", "cursor-agent login"],
    ["mistral-vibe-acp", "Mistral Vibe CLI", "vibe"],
  ] as const) {
    await act(async () => { acpAction(id, "+ Add account").click(); });
    const guide = win.document.querySelector(`[data-acp-login-guide="${id}"]`);
    expect(guide).not.toBeNull();
    expect(guide?.textContent).toContain(cliName);
    expect(guide?.querySelector("code.chip")?.textContent).toBe(loginCmd);
  }
  expect(logins).toEqual([["my-agy", true]]);
  expect(posted).toEqual([]);
});

test("ACP / SDK shows an accurate 1-time dismissible notice banner and restores focus on dismiss", async () => {
  await mount("acp");
  const notice = win.document.querySelector("[data-acp-first-connect-notice]");
  expect(notice).not.toBeNull();
  expect(notice?.textContent).toContain("Antigravity delegation is open by default");
  expect(notice?.textContent).toContain("Terms of Service risk");
  expect(notice?.textContent).toContain("Mistral Vibe also allows delegation by default");
  expect(notice?.textContent).toContain("OCX_VIBE_ACP_DELEGATION=0");

  const dismiss = notice!.querySelector("button") as unknown as HTMLButtonElement;
  dismiss.focus();
  await act(async () => { dismiss.click(); });
  expect(win.document.querySelector("[data-acp-first-connect-notice]")).toBeNull();
  expect(win.document.activeElement?.getAttribute("role")).toBe("tab");

  // Persisted dismissal stays hidden on remount.
  await mount("acp");
  expect(win.document.querySelector("[data-acp-first-connect-notice]")).toBeNull();
});

test("Anthropic Paid API card shows the localized monthly API credit badge, Max/Ultra/Team eligibility, and wrapping preset layout", async () => {
  await mount("paid");
  const row = [...win.document.querySelectorAll(".provider-catalog-row-wrap > button")]
    .find(el => el.textContent?.includes("Anthropic (API key)"));
  expect(row).toBeDefined();
  expect(row?.className).toContain("provider-catalog-preset-row");
  expect(row?.firstElementChild?.classList.contains("provider-icon")).toBe(true);
  const info = row?.querySelector(":scope > .provider-catalog-preset-info");
  const badges = row?.querySelector(":scope > .provider-catalog-badges");
  const hint = row?.querySelector(":scope > .provider-catalog-credit-hint");
  expect(info).not.toBeNull();
  expect(badges).not.toBeNull();
  expect(hint).not.toBeNull();
  expect(row?.textContent).toContain("Monthly API credits");
  expect(hint?.textContent).toContain("Claude Max, Ultra, and Team plans");
  expect(hint?.textContent).toContain("Max $100 · Ultra $200 · Team up to $500");
  expect(hint?.textContent).toContain("Console organization");

  // Guard both modern and classic stylesheets so narrow viewports (360px) never crush the card text column.
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const modernCss = readFileSync(join(import.meta.dir, "../src/styles/provider-catalog.css"), "utf8");
  const classicCss = readFileSync(join(import.meta.dir, "../classic/src/styles/provider-catalog.css"), "utf8");
  expect(classicCss).toBe(modernCss);
  expect(modernCss).toMatch(/\.list-row\.provider-catalog-preset-row\s*\{[^}]*flex-wrap:\s*wrap;/);
  expect(modernCss).toMatch(/\.provider-catalog-badges\s*\{[^}]*flex-wrap:\s*wrap;/);
  expect(modernCss).toMatch(/provider-catalog-preset-info\s*\{[^}]*flex:\s*1 1 160px;/);
  expect(modernCss).toMatch(/\.provider-catalog-credit-hint\s*\{[^}]*flex:\s*1 0 100%;/);
});

test("buildAddModalAccountRows omits duplicate agy-acp rows and oauthLabel resolves all newly added labels", () => {
  const t: TFn = (key, vars) => interpolate(en[key], vars);
  const config = {
    port: 10100,
    defaultProvider: "openai",
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" },
      "antigravity-acp": { adapter: "agy-acp", authMode: "key", baseUrl: "https://antigravity.google/docs/cli/acp" },
    },
  } as unknown as ProvidersConfig;
  const rows = buildAddModalAccountRows(config, ["command-code", "orcarouter-oauth", "kiro", "m365-copilot", "nous"], t);
  expect(rows.some(r => r.id === "antigravity-acp")).toBe(false);
  expect(oauthLabel("command-code")).toBe("Command Code - Auth");
  expect(oauthLabel("orcarouter-oauth")).toBe("OrcaRouter - Auth");
  expect(oauthLabel("kiro")).toBe("Kiro (AWS CodeWhisperer)");
  expect(oauthLabel("m365-copilot")).toBe("Microsoft 365 Copilot");
  expect(oauthLabel("nous")).toBe("Nous Portal");
});

test("StepCode setup names its own CLI and API-key alternative and saves without a key", async () => {
  await mount("acp");
  await act(async () => { acpAction("step-cli", "+ Add account").click(); });
  expect(warning()?.textContent).toContain("StepCode");
  expect(warning()?.textContent).toContain("Step Plan");
  expect(warning()?.textContent).toContain("step --sdk-stdio");
  expect(warning()?.textContent).toContain("stepfun");
  expect(warning()?.textContent).not.toContain("anthropic-apikey");
  expect(win.document.querySelector('input[type="password"]')).toBeNull();

  const addButton = [...win.document.querySelectorAll("button.btn-primary")]
    .find(el => el.textContent === "Add provider") as unknown as HTMLButtonElement;
  await act(async () => { addButton.click(); await new Promise(r => setTimeout(r, 20)); });
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({ name: "step-cli", provider: { adapter: "step-cli" } });
  expect(posted[0]?.provider).not.toHaveProperty("apiKey");
  expect(added).toEqual(["step-cli"]);
});

test("selecting claude-cli shows the subscription warning above Add, and Add still saves", async () => {
  await mount("acp");
  expect(warning()).toBeNull();
  await act(async () => { acpAction("claude-cli", "+ Add account").click(); });

  const note = warning();
  expect(note).not.toBeNull();
  expect(note?.getAttribute("role")).toBe("note");
  expect(note?.textContent).toContain("Subscription CLI, not an API key");
  expect(note?.textContent).toContain("Claude Code CLI");
  expect(note?.querySelector("code.chip")?.textContent).toBe("claude -p");
  expect(note?.textContent).toContain("anthropic-apikey");
  // The green free-tier box and the key field are replaced, not shown beside the warning.
  expect(win.document.body.textContent).not.toContain("Free tier");
  expect(win.document.querySelector('input[type="password"]')).toBeNull();

  // The form keeps the preset's own adapter rather than falling back to the first option.
  const adapter = win.document.querySelector('[role="combobox"][aria-label="Adapter"]') as unknown as HTMLButtonElement;
  expect(selectValue(adapter)).toBe("claude-cli");

  const addButton = [...win.document.querySelectorAll("button.btn-primary")]
    .find(el => el.textContent === "Add provider") as unknown as HTMLButtonElement;
  expect(addButton).toBeDefined();
  // Document order: the warning renders before the save control.
  expect(Boolean(note!.compareDocumentPosition(addButton as never) & 4)).toBe(true);
  await act(async () => { addButton.click(); });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  expect(posted).toHaveLength(1);
  expect((posted[0]?.provider as { adapter?: string } | undefined)?.adapter).toBe("claude-cli");
  expect(posted[0]?.name).toBe("claude-cli");
  expect(added).toEqual(["claude-cli"]);
});

test("a keyless free row keeps the free-tier box and no subscription warning", async () => {
  await mount("free");
  const row = [...win.document.querySelectorAll(".provider-catalog-row-wrap > button")]
    .find(el => (el.textContent ?? "").includes("Keyless Free")) as unknown as HTMLButtonElement;
  await act(async () => { row.click(); });
  expect(warning()).toBeNull();
  expect(win.document.body.textContent).toContain("Free tier");
});

test("the Antigravity ACP row is a subscription CLI with its own warning, never a free tier", async () => {
  await mount("free");
  expect(rowsText()).not.toContain("Antigravity CLI");
  await mount("acp");
  expect(rowsText()).toContain("Antigravity CLI (ACP, local)");
  await act(async () => { acpAction("antigravity-acp", "+ Add account").click(); });
  const note = warning();
  expect(note?.textContent).toContain("Subscription CLI, not an API key");
  expect(note?.textContent).toContain("agy acp");
  // Every admitted client can spend this account's quota by default, so the warning says that and how to limit it.
  expect(note?.textContent).toContain("proxy host");
  expect(note?.textContent).toContain("every client the proxy admits can use it");
  expect(note?.textContent).toContain("OCX_AGY_ACP_DELEGATION=0");
  expect(note?.textContent).toContain("google");
  expect(note?.textContent).not.toContain("Claude");
  expect(win.document.body.textContent).not.toContain("Free tier");
  expect(win.document.querySelector('input[type="password"]')).toBeNull();
});

test("Cursor CLI (ACP) accurately documents cursor-agent login default and optional CURSOR_API_KEY override without pointing to experimental OAuth", async () => {
  await mount("acp");
  await act(async () => { acpAction("cursor-acp", "+ Add account").click(); });
  const note = warning();
  expect(note?.textContent).toContain("Cursor CLI");
  expect(note?.textContent).toContain("cursor-agent --disable-auto-update acp");
  expect(note?.textContent).toContain("cursor-agent login");
  expect(note?.textContent).toContain("CURSOR_API_KEY");
  expect(note?.textContent).not.toContain("never used");
  expect(note?.textContent).not.toContain("For API-key billing");
  expect(win.document.body.textContent).not.toContain("Free tier");
  expect(win.document.querySelector('input[type="password"]')).toBeNull();
});

test("Vertex accepts ADC project and location without a dummy API key", async () => {
  await mount("paid");
  const row = [...win.document.querySelectorAll(".provider-catalog-row-wrap > button")]
    .find(el => (el.textContent ?? "").includes("Google Vertex AI")) as unknown as HTMLButtonElement;
  await act(async () => { row.click(); });
  const inputFor = (label: string) => [...win.document.querySelectorAll("label")]
    .find(element => element.textContent?.includes(label))?.querySelector("input") as unknown as HTMLInputElement;
  const project = inputFor("Project ID");
  const location = inputFor("Location");
  expect(project).toBeDefined();
  expect(location).toBeDefined();
  expect(location.getAttribute("aria-label")).toBe("Location (optional)");
  expect(win.document.body.textContent).toContain("Application Default Credentials");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!;
    setter.call(project, "demo-project"); project.dispatchEvent(new win.Event("input", { bubbles: true }));
    setter.call(location, "us-central1"); location.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  const addButton = [...win.document.querySelectorAll("button.btn-primary")]
    .find(el => el.textContent === "Add provider") as unknown as HTMLButtonElement;
  await act(async () => { addButton.click(); await new Promise(r => setTimeout(r, 20)); });
  expect(posted).toHaveLength(1);
  expect(posted[0]?.provider).toMatchObject({ googleMode: "vertex", project: "demo-project", location: "us-central1", liveModels: false });
  expect(posted[0]?.provider).not.toHaveProperty("apiKey");
});

test("Vertex API-key express setup leaves the optional project unset", async () => {
  await mount("paid");
  const row = [...win.document.querySelectorAll(".provider-catalog-row-wrap > button")]
    .find(el => (el.textContent ?? "").includes("Google Vertex AI")) as unknown as HTMLButtonElement;
  await act(async () => { row.click(); });
  const input = win.document.querySelector('input[type="password"]') as unknown as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "fixture-key");
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  const add = [...win.document.querySelectorAll("button.btn-primary")]
    .find(el => el.textContent === "Add provider") as unknown as HTMLButtonElement;
  await act(async () => { add.click(); await new Promise(r => setTimeout(r, 20)); });
  expect(posted[0]?.provider).toMatchObject({ googleMode: "vertex", apiKey: "fixture-key" });
  expect(posted[0]?.provider).not.toHaveProperty("project");
  expect(posted[0]?.provider).not.toHaveProperty("location");
});
