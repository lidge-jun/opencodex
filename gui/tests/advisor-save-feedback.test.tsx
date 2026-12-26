import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { AdvisorEditor, type AdvisorSettings } from "../src/pages/Advisor";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { advisorModelValues } from "../src/advisor-models";
import { AdvisorActivityTable } from "../src/pages/advisor/AdvisorActivity";
import type { AdvisorMcpClientStatusDto } from "../src/pages/advisor/AdvisorClientMcpPanel";
import { renderToStaticMarkup } from "react-dom/server";
import { chooseOption, selectOptions, selectTrigger, selectValue } from "./helpers/custom-select";

const globals = [
  "document",
  "window",
  "navigator",
  "localStorage",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
const originalFetch = globalThis.fetch;

const initialSettings: AdvisorSettings = {
  enabled: true,
  model: "expert/gpt-6-astra",
  effort: "medium",
  policy: "manual",
  contextMode: "context",
  timeoutMs: 5000,
  contextSharingConsent: "v1",
};

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousGlobals = Object.fromEntries(
    globals.map(key => [key, Reflect.get(globalThis, key)]),
  ) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/#advisor" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  clearClientResourceStoresForTests();
  globalThis.fetch = originalFetch;
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

const catalogValues = ["expert/gpt-first", "expert/gpt-second", "expert/model-1", "expert/model-2", "expert/gpt-unmount",
  "gpt-6-astra", "devin/swe-2", "personal/gpt-6-astra", "combo/review", "custom/vendor-model"];

async function mountEditor(initial = initialSettings, loadCatalog: () => Response | Promise<Response> = () =>
  Response.json(catalogValues.map(namespaced => ({ namespaced }))),
  initialMcpClients: readonly AdvisorMcpClientStatusDto[] = [],
): Promise<{ root: Root; container: HTMLElement }> {
  const saveFetch = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith("/api/models") ? Promise.resolve(loadCatalog()) : saveFetch(input, init)) as typeof fetch;
  const container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.append(container as never);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <AdvisorEditor apiBase="http://localhost:3000" initial={initial} initialMcpClients={initialMcpClients} />
      </LanguageProvider>,
    );
  });
  return { root, container };
}

async function setModel(container: HTMLElement, value: string): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>("#advisor-model")!;
  expect(trigger).toBeTruthy();
  await act(async () => { trigger.click(); });
  const option = [...testWindow.document.querySelectorAll<HTMLButtonElement>("[role=option]")]
    .find(item => value === "" ? item.textContent === "Clear model" : item.textContent === value);
  expect(option).toBeTruthy();
  await act(async () => {
    option!.click();
  });
}

async function clickSave(container: HTMLElement): Promise<void> {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button.btn")]
    .find(item => item.textContent === "Save advisor settings")!;
  expect(button).toBeTruthy();
  await act(async () => {
    button.click();
    // Allow the microtask queue to run for async save
    await new Promise(r => setTimeout(r, 0));
  });
}

test("native Codex registration requires explicit selection and still shows client confirmation", async () => {
  const codex: AdvisorMcpClientStatusDto = {
    clientId: "codex",
    label: "Codex",
    detected: true,
    routed: true,
    mounted: false,
    selected: false,
    defaultAutoMount: false,
    supportsHooks: false,
    supportsSkills: false,
    hooksMounted: false,
    skillMounted: false,
    trustStatus: "not_mounted",
    configPath: "/synthetic/.codex/config.toml",
    trustNoteZh: "",
    trustNoteEn: "",
  };
  const claude: AdvisorMcpClientStatusDto = {
    ...codex,
    clientId: "claude",
    label: "Claude Code",
    defaultAutoMount: true,
  };
  const submitted: AdvisorSettings[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const settings = JSON.parse(String(init?.body)) as AdvisorSettings;
    submitted.push(settings);
    return Response.json({
      settings,
      runnable: true,
      mcpClients: [
        { ...codex, mounted: true, selected: true, trustStatus: "action_required", registrationOwner: "operator" },
        claude,
      ],
    });
  }) as typeof fetch;
  const { root, container } = await mountEditor(
    { ...initialSettings, autoMountMcp: true },
    undefined,
    [codex, claude],
  );
  try {
    const checkbox = container.querySelector<HTMLInputElement>('input[aria-labelledby="advisor-mcp-client-codex"]')!;
    const row = checkbox.closest("label")!;
    expect(checkbox.checked).toBe(false);
    expect(row.textContent).toContain("Not connected");
    const selectRouted = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find(button => button.textContent === "Select all routed clients")!;
    const claudeCheckbox = container.querySelector<HTMLInputElement>('input[aria-labelledby="advisor-mcp-client-claude"]')!;
    await act(async () => { claudeCheckbox.click(); });
    expect(claudeCheckbox.checked).toBe(false);
    await act(async () => { selectRouted.click(); });
    expect(claudeCheckbox.checked).toBe(true);
    expect(checkbox.checked).toBe(false);
    await act(async () => { checkbox.click(); });
    expect(checkbox.checked).toBe(true);
    await clickSave(container);
    expect(submitted).toHaveLength(1);
    expect(submitted[0]?.mcpClients).toEqual(["claude", "codex"]);
    expect(row.textContent).toContain("Registered");
    expect(row.textContent).toContain("Check in Codex");
    const note = row.querySelector("#advisor-mcp-note-codex")!;
    expect(note.textContent).toContain("Registration confirms the server entry");
    expect(note.textContent).toContain("Check in Codex that consult_advisor is available");
    expect(note.textContent).toContain("approve it in Codex");
    expect(row.textContent).toContain("This existing registration stays in place if you deselect Codex.");
    expect(row.textContent).not.toContain("Connected");
    expect(row.textContent).not.toContain("Trusted");
  } finally { await act(async () => root.unmount()); }
});

test("question-only mode saves explicitly, pauses policy selection and can be switched back", async () => {
  const submitted: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    submitted.push(body);
    return Response.json({ settings: body, runnable: true });
  }) as typeof fetch;
  const { root, container } = await mountEditor();
  try {
    const checkbox = container.querySelector<HTMLInputElement>("#advisor-question-only")!;
    const policy = container.querySelector<HTMLSelectElement>("#advisor-policy")!;
    expect(checkbox.checked).toBe(false);
    await act(async () => { checkbox.click(); });
    expect(policy.disabled).toBe(true);
    expect(container.textContent).toContain("Automatic consultations are paused");
    await clickSave(container);
    expect(submitted[0]!.contextMode).toBe("question-only");
    expect(submitted[0]!.model).toBe(initialSettings.model);
    await act(async () => { checkbox.click(); });
    expect(policy.disabled).toBe(false);
    await clickSave(container);
    expect(submitted[1]!.contextMode).toBe("context");
  } finally { await act(async () => root.unmount()); }
});

test("adaptive policy exposes and saves the server-enforced task allowance", async () => {
  let submitted: unknown;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    submitted = JSON.parse(String(init?.body));
    return Response.json({ settings: submitted, runnable: true });
  }) as typeof fetch;
  const { root, container } = await mountEditor({ ...initialSettings, policy: "adaptive", maxConsultationsPerTask: 3 });
  const label = [...container.querySelectorAll("label")]
    .find(item => item.textContent === "Consultations per task");
  // The visible label still names the control: `htmlFor` points at the Select trigger.
  const limit = label?.control as HTMLButtonElement;
  expect(limit).toBeTruthy();
  expect(limit.getAttribute("role")).toBe("combobox");
  expect(selectValue(limit)).toBe("3");
  await chooseOption(limit, "2");
  await clickSave(container);
  expect(submitted).toMatchObject({ policy: "adaptive", maxConsultationsPerTask: 2, contextSharingConsent: "v1" });
  await act(async () => root.unmount());
});

test("activity distinguishes requested, mapped, and unreported reasoning and usage", () => {
  const html = renderToStaticMarkup(<LanguageProvider><AdvisorActivityTable entries={[
    { id: "known", startedAt: 1000, trigger: "repair_failure", workerModel: "worker", advisorModel: "expert", requestedEffort: "max", effectiveEffort: "high", status: "ok", durationMs: 45, usage: { inputTokens: 10, outputTokens: 3 } },
    { id: "unknown", startedAt: 1001, trigger: "manual", workerModel: "worker", advisorModel: "expert", requestedEffort: "max", effectiveEffort: null, status: "failed", durationMs: 20 },
    { id: "capped", startedAt: 1002, trigger: "manual", workerModel: "worker", advisorModel: "expert", requestedEffort: "max", effectiveEffort: null, status: "blocked", durationMs: 0 },
  ]} /></LanguageProvider>);
  expect(html).toContain("Repair failed again");
  expect(html).toContain("max → high");
  expect(html).toContain("max → unreported");
  expect(html).toContain("Advice returned");
  expect(html).toContain("Failed");
  expect(html).toContain("Blocked");
  expect(html).not.toContain("Budget blocked");
});

test("Case 1: a new save clears previous success feedback and fails with only error notice visible", async () => {
  let saveCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/advisor/settings") && init?.method === "PUT") {
      saveCount += 1;
      if (saveCount === 1) {
        return new Response(
          JSON.stringify({
            settings: { ...initialSettings, model: "expert/gpt-first" },
            runnable: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ error: { message: "Simulated save failure" } }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { root, container } = await mountEditor();

  // Save 1: succeeds
  await setModel(container, "expert/gpt-first");
  await clickSave(container);

  expect(container.querySelector(".notice-ok")?.textContent).toContain("Advisor settings saved.");
  expect(container.querySelector(".notice-err")).toBeNull();

  // Save 2: started before 2500ms and fails
  await setModel(container, "expert/gpt-second");
  await clickSave(container);

  // Success notice must be cleared immediately when save 2 starts; only error notice visible
  expect(container.querySelector(".notice-ok")).toBeNull();
  expect(container.querySelector(".notice-err")?.textContent).toContain("Simulated save failure");

  await act(async () => {
    root.unmount();
  });
});

test("Case 2: a second save before timer 1 expires cancels timer 1 and keeps its own feedback active", async () => {
  let currentModel = initialSettings.model;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/advisor/settings") && init?.method === "PUT") {
      const parsed = JSON.parse(init.body as string);
      currentModel = parsed.model;
      return new Response(
        JSON.stringify({
          settings: { ...initialSettings, model: currentModel },
          runnable: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { root, container } = await mountEditor();

  // Save 1 at t=0
  await setModel(container, "expert/model-1");
  await clickSave(container);
  expect(container.querySelector(".notice-ok")?.textContent).toContain("Advisor settings saved.");

  // Advance 1000ms
  await act(async () => {
    await new Promise(r => setTimeout(r, 1000));
  });
  expect(container.querySelector(".notice-ok")).not.toBeNull();

  // Save 2 at t=1000ms
  await setModel(container, "expert/model-2");
  await clickSave(container);
  expect(container.querySelector(".notice-ok")?.textContent).toContain("Advisor settings saved.");

  // Advance 1600ms (total elapsed 2600ms; timer 1 would have expired at 2500ms)
  await act(async () => {
    await new Promise(r => setTimeout(r, 1600));
  });
  // Timer 1 must NOT have cleared save 2's feedback!
  expect(container.querySelector(".notice-ok")?.textContent).toContain("Advisor settings saved.");

  // Advance another 1000ms (total elapsed from save 2 is 2600ms > 2500ms)
  await act(async () => {
    await new Promise(r => setTimeout(r, 1000));
  });
  // Now timer 2 has expired and notice is cleared
  expect(container.querySelector(".notice-ok")).toBeNull();

  await act(async () => {
    root.unmount();
  });
});

test("Case 3: component unmount with a pending timer cleans up without post-unmount effects", async () => {
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        settings: { ...initialSettings, model: "expert/gpt-unmount" },
        runnable: true,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const { root, container } = await mountEditor();

  await setModel(container, "expert/gpt-unmount");
  await clickSave(container);
  expect(container.querySelector(".notice-ok")).not.toBeNull();

  // Unmount while 2500ms timer is pending
  await act(async () => {
    root.unmount();
  });

  // Advance time past the 2500ms timeout
  await act(async () => {
    await new Promise(r => setTimeout(r, 2600));
  });

  // No error thrown and unmount cleanup succeeded
});

test("catalog selection saves exact native, provider, account, combo and custom identifiers and can clear", async () => {
  const submitted: AdvisorSettings[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const settings = JSON.parse(init!.body as string) as AdvisorSettings;
    submitted.push(settings);
    return Response.json({ settings, runnable: !!settings.model });
  }) as typeof fetch;
  const { root, container } = await mountEditor();
  expect(container.querySelector('input[type="text"]')).toBeNull();
  for (const value of ["gpt-6-astra", "devin/swe-2", "personal/gpt-6-astra", "combo/review", "custom/vendor-model", ""]) {
    await setModel(container, value);
    await clickSave(container);
    expect(submitted.at(-1)).toEqual({ ...initialSettings, model: value });
  }
  await act(async () => root.unmount());
});

test("unlisted saved identifier survives catalog load and unrelated setting save", async () => {
  let submitted: AdvisorSettings | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    submitted = JSON.parse(init!.body as string);
    return Response.json({ settings: submitted, runnable: true });
  }) as typeof fetch;
  const initial = { ...initialSettings, model: "Gpt-6-Astra" };
  const { root, container } = await mountEditor(initial);
  expect(container.querySelector("#advisor-model")?.textContent).toContain(initial.model);
  expect(container.textContent).toContain("saved identifier is preserved");
  expect(submitted).toBeUndefined();
  await chooseOption(selectTrigger(container, "#advisor-policy"), "preflight");
  await clickSave(container);
  expect(submitted).toEqual({ ...initial, policy: "preflight" });
  await act(async () => root.unmount());
});

test("Advisor fallback loads, saves and clears independently of the primary model and MCP auto-connect", async () => {
  const submitted: AdvisorSettings[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as AdvisorSettings;
    submitted.push(body);
    return Response.json({ settings: body, runnable: true });
  }) as typeof fetch;
  const initial = { ...initialSettings, model: "expert/gpt-first", fallbackModel: "saved/unlisted", autoMountMcp: false };
  const { root, container } = await mountEditor(initial);
  try {
    const primary = selectTrigger(container, "#advisor-model");
    const fallback = selectTrigger(container, "#advisor-fallback-model");
    const autoMount = container.querySelector<HTMLInputElement>("#advisor-auto-mount-mcp")!;
    expect(fallback.getAttribute("aria-label")).toBe("Fallback model");
    expect(container.textContent).toContain("For proxy-routed workers using the primary Advisor model");
    expect(selectValue(fallback)).toBe("saved/unlisted");
    expect((await selectOptions(fallback)).find(option => option.value === initial.model)?.disabled).toBe(true);
    expect(autoMount.checked).toBe(false);

    await chooseOption(fallback, "expert/gpt-second");
    await clickSave(container);
    expect(submitted[0]).toEqual({ ...initial, fallbackModel: "expert/gpt-second" });
    expect(selectValue(primary)).toBe(initial.model);

    await act(async () => { autoMount.click(); });
    await clickSave(container);
    expect(submitted[1]).toEqual({ ...initial, fallbackModel: "expert/gpt-second", autoMountMcp: true });

    await chooseOption(fallback, "");
    await clickSave(container);
    expect(submitted[2]).toEqual({ ...initial, fallbackModel: "", autoMountMcp: true });
    expect(selectValue(fallback)).toBe("");
    expect(selectValue(primary)).toBe(initial.model);
  } finally { await act(async () => root.unmount()); }
});

test("Advisor warns about a saved or newly matching fallback without clearing it", async () => {
  const submitted: AdvisorSettings[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const settings = JSON.parse(String(init?.body)) as AdvisorSettings;
    submitted.push(settings);
    return Response.json({ settings, runnable: true });
  }) as typeof fetch;
  const initial = { ...initialSettings, model: "expert/gpt-first", fallbackModel: "expert/gpt-first" };
  const { root, container } = await mountEditor(initial);
  const warning = "The primary and fallback selections match.";
  const fallback = selectTrigger(container, "#advisor-fallback-model");
  try {
    expect(container.querySelector(".notice-warn")?.textContent).toContain(warning);
    expect(selectValue(fallback)).toBe(initial.fallbackModel);
    expect(container.textContent).toContain("choose a different concrete model as fallback");

    await chooseOption(selectTrigger(container, "#advisor-policy"), "preflight");
    await clickSave(container);
    expect(submitted[0]).toEqual({ ...initial, policy: "preflight" });

    await setModel(container, "expert/gpt-second");
    expect(container.textContent).not.toContain(warning);
    await setModel(container, "expert/gpt-first");
    expect(container.querySelector(".notice-warn")?.textContent).toContain(warning);

    await chooseOption(fallback, "");
    expect(container.textContent).not.toContain(warning);
    await clickSave(container);
    expect(submitted[1]).toEqual({ ...initial, policy: "preflight", fallbackModel: "" });
  } finally { await act(async () => root.unmount()); }
});

test("identical saved combo selectors display a selection warning without predicting routing", async () => {
  const model = "combo/review";
  const { root, container } = await mountEditor({ ...initialSettings, model, fallbackModel: model });
  try {
    expect(selectValue(selectTrigger(container, "#advisor-fallback-model"))).toBe(model);
    expect(container.querySelector(".notice-warn")?.textContent).toBe("The primary and fallback selections match.");
  } finally { await act(async () => root.unmount()); }
});

test("catalog failure preserves current selection and retry loads canonical choices", async () => {
  let attempts = 0;
  const { root, container } = await mountEditor(initialSettings, () => {
    attempts++;
    return attempts === 1 ? new Response(null, { status: 503 }) : Response.json([{ namespaced: "gpt-6-astra" }]);
  });
  expect(container.textContent).toContain("Could not load models");
  expect(container.textContent).not.toContain("saved identifier is preserved");
  expect(container.querySelector("#advisor-model")?.textContent).toContain(initialSettings.model);
  await act(async () => {
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Retry")!.click();
  });
  expect(attempts).toBe(2);
  expect(container.textContent).not.toContain("Could not load models");
  await setModel(container, "gpt-6-astra");
  expect(container.querySelector("#advisor-model")?.textContent).toBe("gpt-6-astra");
  await act(async () => root.unmount());
});

test("disabled and pending rows are excluded without guessing eligibility from model names", () => {
  expect(advisorModelValues([
    { namespaced: "gpt-6-astra" }, { namespaced: "gpt-6-astra" },
    { namespaced: "disabled/model", disabled: true },
    { namespaced: "pending/model", initialSelectionPending: true },
    { namespaced: "provider/image-named-text-model" },
  ])).toEqual(["gpt-6-astra", "provider/image-named-text-model"]);
});

test("empty catalog keeps the saved value and exposes retry and clear", async () => {
  const { root, container } = await mountEditor(initialSettings, () => Response.json([]));
  expect(container.textContent).toContain("No selectable models");
  expect(container.querySelector("#advisor-model")?.textContent).toContain(initialSettings.model);
  await setModel(container, "");
  expect(container.querySelector("#advisor-model")?.textContent).toBe("Clear model");
  await act(async () => root.unmount());
});

test("cold catalog loading disables selection without replacing the saved identifier", async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  const { root, container } = await mountEditor(initialSettings, () => pending);
  expect(container.querySelector<HTMLButtonElement>("#advisor-model")?.disabled).toBe(true);
  expect(container.querySelector("#advisor-model")?.textContent).toContain(initialSettings.model);
  await chooseOption(selectTrigger(container, "#advisor-policy"), "preflight");
  await act(async () => { resolve(Response.json([{ namespaced: "gpt-6-astra" }])); });
  expect(container.querySelector<HTMLButtonElement>("#advisor-model")?.disabled).toBe(false);
  expect(container.querySelector("#advisor-model")?.textContent).toContain(initialSettings.model);
  expect(selectValue(selectTrigger(container, "#advisor-policy"))).toBe("preflight");
  await act(async () => root.unmount());
});

test("malformed catalog is a load error and preserves the current identifier", async () => {
  const { root, container } = await mountEditor(initialSettings, () => Response.json({ models: [] }));
  expect(container.textContent).toContain("Could not load models");
  expect(container.querySelector("#advisor-model")?.textContent).toContain(initialSettings.model);
  await act(async () => root.unmount());
});

test("partial MCP sync error on HTTP 200 save shows warning with retry without needing a new edit", async () => {
  let putCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.endsWith("/api/advisor/settings") && init?.method === "PUT") {
      putCalls += 1;
      if (putCalls === 2) return new Response(null, { status: 503 });
      return new Response(
        JSON.stringify({
          settings: { ...initialSettings, model: "expert/gpt-first" },
          runnable: true,
          mcpClients: [
            {
              clientId: "qoder",
              label: "Qoder",
              detected: true,
              routed: true,
              mounted: false,
              selected: true,
              defaultAutoMount: true,
              supportsHooks: true,
              supportsSkills: true,
              hooksMounted: false,
              skillMounted: false,
              trustStatus: "not_mounted",
              configPath: "~/.qoder/settings.json",
              trustNoteZh: "",
              trustNoteEn: "",
            },
          ],
          mcpSync: putCalls === 1
            ? { mounted: [], unmounted: [], errors: [{ clientId: "qoder", message: "invalid JSON" }] }
            : { mounted: ["qoder"], unmounted: [], errors: [] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/models/all")) {
      return Response.json([{ namespaced: "expert/gpt-partial" }]);
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { root, container } = await mountEditor();
  await setModel(container, "expert/gpt-first");
  await clickSave(container);

  expect(container.querySelector(".notice-ok")).toBeNull();
  const warnTexts = [...container.querySelectorAll(".notice-warn")].map(el => el.textContent ?? "");
  expect(warnTexts.some(text => text.includes("Qoder (invalid JSON)"))).toBe(true);

  const retryBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Retry");
  expect(retryBtn).toBeDefined();
  await act(async () => { retryBtn!.click(); });

  expect(putCalls).toBe(2);
  const retryAfterFailure = [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Retry");
  expect(retryAfterFailure).toBeDefined();
  await act(async () => { retryAfterFailure!.click(); });
  expect(putCalls).toBe(3);
  expect(container.querySelector(".notice-ok")?.textContent).toContain("Advisor settings saved.");
  await act(async () => root.unmount());
});

test("auto mode client selection reflects draft autoMountMcp toggle immediately", async () => {
  const { AdvisorClientMcpPanel } = await import("../src/pages/advisor/AdvisorClientMcpPanel");
  const qoder = {
    clientId: "qoder" as const,
    label: "Qoder",
    detected: true,
    routed: true,
    mounted: true,
    selected: true,
    defaultAutoMount: true,
    supportsHooks: true,
    supportsSkills: true,
    hooksMounted: true,
    skillMounted: true,
    trustStatus: "needs_confirmation" as const,
    configPath: "~/.qoder/settings.json",
    trustNoteZh: "",
    trustNoteEn: "",
  };
  const onHtml = renderToStaticMarkup(
    <LanguageProvider>
      <AdvisorClientMcpPanel
        clients={[qoder]}
        autoMountMcp={true}
        explicitClients={null}
        disabled={false}
        onChangeAutoMount={() => {}}
        onChangeClients={() => {}}
        onUseAutoMode={() => {}}
      />
    </LanguageProvider>,
  );
  const offHtml = renderToStaticMarkup(
    <LanguageProvider>
      <AdvisorClientMcpPanel
        clients={[qoder]}
        autoMountMcp={false}
        explicitClients={null}
        disabled={false}
        onChangeAutoMount={() => {}}
        onChangeClients={() => {}}
        onUseAutoMode={() => {}}
      />
    </LanguageProvider>,
  );
  // Two checkboxes: auto-mount toggle + qoder client checkbox.
  expect((onHtml.match(/checked=""/g) ?? []).length).toBe(2);
  expect((offHtml.match(/checked=""/g) ?? []).length).toBe(0);
  // The mode badge says auto-connect is off instead of claiming it follows routes.
  expect(onHtml).toContain("Auto — follows active compatible routes");
  expect(onHtml).toContain('aria-labelledby="advisor-mcp-client-qoder"');
  expect(onHtml).toContain('aria-describedby="advisor-mcp-note-qoder"');
  expect(offHtml).toContain("Off — choose clients below or turn on auto-connect");
  expect(offHtml).not.toContain("Auto — follows active compatible routes");
  const calls: string[] = [];
  const container = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.append(container as never);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  await act(async () => root.render(<LanguageProvider><AdvisorClientMcpPanel clients={[qoder]} autoMountMcp={false}
    explicitClients={["qoder"]} disabled={false} onChangeAutoMount={v => calls.push(`auto:${v}`)}
    onChangeClients={v => calls.push(`clients:${v}`)} onUseAutoMode={() => calls.push("auto-mode")} /></LanguageProvider>));
  const auto = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Use automatic sync"));
  expect(auto).toBeDefined();
  await act(async () => { auto!.click(); });
  expect(calls).toEqual(["auto-mode"]);
  await act(async () => root.unmount());
});
