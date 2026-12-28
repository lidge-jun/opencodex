import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import ProviderSettings from "../src/components/provider-workspace/ProviderSettings";
import type { ProviderUpdatePatch } from "../src/components/provider-workspace/types";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import { acceptActionDialog, actionDialogOpen, dismissActionDialog } from "./helpers/action-dialog";
import { chooseOption, selectOptions, selectValue } from "./helpers/custom-select";

function mockDaybreakRoster(reply: (signal?: AbortSignal | null) => Response | Promise<Response>) {
  const requests: string[] = [];
  globalThis.fetch = (async (url, options) => {
    requests.push(String(url));
    if (!String(url).endsWith("/api/providers/daybreak-models")) return Response.json({});
    return reply(options?.signal);
  }) as typeof fetch;
  return requests;
}

const globals = ["document", "window", "navigator", "localStorage", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT",
  "confirm", "alert", "prompt", "fetch"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
/** Platform dialogs reached, which must stay empty: the app's webview draws none of them. */
let touched: string[];

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  touched = [];
  testWindow = new Window({ url: "http://localhost/#providers/workspace" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    HTMLElement: { configurable: true, value: testWindow.HTMLElement },
  });
  for (const name of ["confirm", "alert", "prompt"] as const) {
    const trap = () => { touched.push(name); throw new Error(`${name}() must not be reached`); };
    Object.defineProperty(globalThis, name, { configurable: true, value: trap });
    Object.defineProperty(testWindow, name, { configurable: true, value: trap });
  }
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
  expect(touched).toEqual([]);
});

const dialogDocument = () => testWindow.document as unknown as Document;

function openAiItem(mode: "pool" | "direct" = "pool"): WorkspaceItem {
  return {
    name: "openai",
    adapter: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward",
    codexAccountMode: mode,
  } as WorkspaceItem;
}

async function mountSettings(
  item: WorkspaceItem,
  onUpdateProvider?: (name: string, patch: ProviderUpdatePatch) => Promise<{ ok: boolean; error?: string }>,
  accountModeFocusToken = 0,
): Promise<{
  root: Root;
  container: HTMLElement;
  patches: ProviderUpdatePatch[];
  rerender: (item: WorkspaceItem) => Promise<void>;
}> {
  const patches: ProviderUpdatePatch[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const renderItem = (it: WorkspaceItem) => (
    <LanguageProvider>
      <ProviderSettings
        item={it}
        accountModeFocusToken={accountModeFocusToken}
        onUpdateProvider={async (name, patch) => {
          patches.push(patch);
          return onUpdateProvider ? onUpdateProvider(name, patch) : { ok: true };
        }}
      />
    </LanguageProvider>
  );
  await act(async () => {
    root = createRoot(container);
    root.render(renderItem(item));
  });
  return {
    root,
    container,
    patches,
    rerender: (it: WorkspaceItem) => act(async () => { root.render(renderItem(it)); }),
  };
}

/** The account-mode picker: the app's Select trigger whose value is a mode. */
function modeSelect(container: HTMLElement): HTMLButtonElement {
  const select = [...container.querySelectorAll<HTMLButtonElement>("[role=combobox]")]
    .find(s => selectValue(s) === "pool" || selectValue(s) === "direct");
  expect(select).toBeTruthy();
  return select!;
}

/**
 * Picks a mode and answers the in-page consent dialog. The gate used to be `confirm()`,
 * which this file stubbed — and which the desktop webview answers false without drawing,
 * so the control could not be used there at all.
 */
async function chooseMode(select: HTMLButtonElement, value: string, answer: "accept" | "dismiss" = "accept"): Promise<void> {
  await chooseOption(select, value);
  expect(actionDialogOpen(dialogDocument())).toBe(true);
  await act(async () => {
    if (answer === "accept") acceptActionDialog(dialogDocument());
    else dismissActionDialog(dialogDocument());
    await Promise.resolve();
  });
}

test("opting into extended overload waits preserves the configured number of sends", async () => {
  const { root, container, patches } = await mountSettings({ ...openAiItem("pool"), transientRetryOn5xx: { attempts: 3 } });
  const wait = container.querySelector<HTMLButtonElement>('[aria-label="Wait between retries on overload"]')!;
  expect(selectValue(wait)).toBe("standard");
  expect(container.querySelector(".pwi-settings-sticky-bar")).toBeNull();
  await chooseOption(wait, "extended");
  const save = container.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!;
  await act(async () => { save.click(); });
  expect(patches).toEqual([{ transientRetryOn5xx: { edit: { overloadBackoff: "extended" } } }]);
  await act(async () => { root.unmount(); });
});

test("the ChatGPT settings picker saves the selected number of extra retries", async () => {
  const { root, container, patches } = await mountSettings(openAiItem("direct"));
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Same-model retries on server errors"]')!;
  const wait = () => container.querySelector<HTMLButtonElement>('[aria-label="Wait between retries on overload"]');
  expect(select.getAttribute("role")).toBe("combobox");
  expect(select.textContent).toContain("Default (main retries off)");
  expect(wait()).toBeNull();
  await chooseOption(select, "0");
  expect(wait()).toBeNull();
  await chooseOption(select, "5");
  expect(selectValue(wait()!)).toBe("standard");
  await chooseOption(wait()!, "extended");
  await chooseOption(select, "");
  expect(wait()).toBeNull();
  await chooseOption(select, "5");
  expect(selectValue(wait()!)).toBe("standard");
  const hold = container.querySelector<HTMLInputElement>('input[placeholder="10000"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(hold, "90000");
    hold.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
  });
  const saveButton = container.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!;
  await act(async () => {
    saveButton.click();
  });
  expect(patches).toEqual([{ transientRetryOn5xx: { edit: { attempts: 6, holdMaxMs: 90000 } } }]);
  await act(async () => {
    root.unmount();
  });
});

test("Daybreak uses authenticated options even when the general model picker hides them", async () => {
  const requests = mockDaybreakRoster(() => Response.json({ models: ["blue-eligible"] }));
  const item = { ...openAiItem(), models: ["general-only"], supportsCodexDaybreakModelSelection: true };
  const { root, container, patches } = await mountSettings(item);
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Daybreak Blue model"]')!;
  expect(selectValue(select)).toBe("");
  expect((await selectOptions(select)).map(option => option.value)).toEqual(["", "blue-eligible"]);
  expect(container.querySelector(".pwi-settings-sticky-bar")).toBeNull();
  await chooseOption(select, "blue-eligible");
  await act(async () => { container.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!.click(); });
  expect(patches).toEqual([{ codexDaybreakModel: "blue-eligible" }]);
  expect(requests).toEqual(["/api/providers/daybreak-models"]);
  await act(async () => { root.unmount(); });
});

test("save a Blue pin and re-enable retries together, then reload and clear the pin alone", async () => {
  mockDaybreakRoster(() => Response.json({ models: ["gpt-6-sol"] }));
  const item = { ...openAiItem("pool"), supportsCodexDaybreakModelSelection: true,
    transientRetryOn5xx: { enabled: false, attempts: 3, holdMaxMs: 45_000 } };
  const first = await mountSettings(item);
  const select = (el: HTMLElement, label: string) => el.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  const save = async (el: HTMLElement) => {
    await act(async () => { el.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!.click(); });
  };
  const blue = "Daybreak Blue model";
  const count = "Same-model retries on server errors";
  const wait = "Wait between retries on overload";
  await chooseOption(select(first.container, blue), "gpt-6-sol");
  await chooseOption(select(first.container, count), "2");
  await chooseOption(select(first.container, wait), "extended");
  await save(first.container);
  expect(first.patches).toEqual([{ codexDaybreakModel: "gpt-6-sol",
    transientRetryOn5xx: { edit: { attempts: 3, overloadBackoff: "extended" } } }]);
  await act(async () => { first.root.unmount(); });

  const next = await mountSettings({ ...item, codexDaybreakModel: first.patches[0].codexDaybreakModel!,
    transientRetryOn5xx: { attempts: 3, overloadBackoff: "extended", holdMaxMs: item.transientRetryOn5xx.holdMaxMs } });
  expect(selectValue(select(next.container, blue))).toBe("gpt-6-sol");
  expect(selectValue(select(next.container, count))).toBe("2");
  expect(selectValue(select(next.container, wait))).toBe("extended");
  expect(next.container.querySelector(".pwi-settings-sticky-bar")).toBeNull();
  await chooseOption(select(next.container, blue), "");
  await save(next.container);
  expect(next.patches).toEqual([{ codexDaybreakModel: null }]);
  await act(async () => { next.root.unmount(); });
});

test("a saved Daybreak pin stays visible when unavailable and can be cleared to automatic", async () => {
  mockDaybreakRoster(() => Response.json({ models: [] }));
  const item = { ...openAiItem("direct"), codexDaybreakModel: "previous-blue", supportsCodexDaybreakModelSelection: true };
  const { root, container, patches } = await mountSettings(item);
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Daybreak Blue model"]')!;
  expect(selectValue(select)).toBe("previous-blue");
  expect((await selectOptions(select)).at(-1)).toMatchObject({ label: "previous-blue (unavailable)", disabled: true });
  expect(container.textContent).toContain("No models are confirmed for manual selection.");
  expect(container.querySelector(".pwi-settings-sticky-bar")).toBeNull();
  await chooseOption(select, "");
  await act(async () => { container.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!.click(); });
  expect(patches).toEqual([{ codexDaybreakModel: null }]);
  await act(async () => { root.unmount(); });
});

test.each([
  ["503", () => new Response(null, { status: 503 })],
  ["timeout", () => Promise.reject(new DOMException("Timed out", "TimeoutError"))],
  ["malformed roster", () => Response.json({})],
] as const)("a Daybreak %s keeps the saved pin and retries only on request", async (_label, firstResponse) => {
  let recover = false;
  const requests = mockDaybreakRoster(() => recover ? Response.json({ models: ["previous-blue"] }) : firstResponse());
  const item = { ...openAiItem(), codexDaybreakModel: "previous-blue", supportsCodexDaybreakModelSelection: true };
  const { root, container, patches, rerender } = await mountSettings(item);
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Daybreak Blue model"]')!;
  expect(selectValue(select)).toBe("previous-blue");
  const options = await selectOptions(select);
  expect(options.map(option => option.value)).toEqual(["", "previous-blue"]);
  expect(options[0]!.disabled).toBe(false);
  expect(options[1]).toMatchObject({ label: "previous-blue", disabled: true });
  expect(container.textContent).toContain("Could not check which models support Daybreak Blue.");
  expect(container.textContent).not.toContain("No models are confirmed");
  await rerender({ ...item });
  expect(requests).toEqual(["/api/providers/daybreak-models"]);
  recover = true;
  const retry = select.closest(".pwi-settings-field")!.querySelector<HTMLButtonElement>(".btn")!;
  await act(async () => { retry.click(); });
  expect(requests).toEqual(["/api/providers/daybreak-models", "/api/providers/daybreak-models"]);
  expect((await selectOptions(select)).at(-1)).toMatchObject({ value: "previous-blue", disabled: false });
  expect(selectValue(select)).toBe("previous-blue");
  expect(container.textContent).not.toContain("Could not check");
  expect(patches).toEqual([]);
  await act(async () => { root.unmount(); });
});

test("a new Daybreak selection that disappears before saving is not submitted", async () => {
  let models = ["blue-eligible"];
  mockDaybreakRoster(() => Response.json({ models }));
  const item = { ...openAiItem("direct"), supportsCodexDaybreakModelSelection: true };
  const { root, container, patches, rerender } = await mountSettings(item);
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Daybreak Blue model"]')!;
  await chooseOption(select, "blue-eligible");
  models = [];
  await rerender({ ...item, codexAccountMode: "pool" });
  await act(async () => { container.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!.click(); });
  expect(patches).toEqual([]);
  expect(container.textContent).toContain("blue-eligible (unavailable)");
  await act(async () => { root.unmount(); });
});

test("the API-key provider and older dashboards without a Daybreak roster omit the control", async () => {
  const requests = mockDaybreakRoster(() => Response.json({ models: ["unrelated"] }));
  const { root, container, rerender } = await mountSettings(openAiItem());
  const selector = '[aria-label="Daybreak Blue model"]';
  expect(container.querySelector(selector)).toBeNull();
  await rerender({ ...openAiItem(), name: "openai-apikey", authMode: "key", supportsCodexDaybreakModelSelection: true });
  expect(container.querySelector(selector)).toBeNull();
  await act(async () => { root.unmount(); });
  expect(requests).toEqual([]);
});

test("switching account mode aborts an older Daybreak roster without accepting a late response", async () => {
  let release!: (response: Response) => void;
  const signals: (AbortSignal | null | undefined)[] = [];
  mockDaybreakRoster(signal => {
    signals.push(signal);
    return signals.length === 1 ? new Promise<Response>(resolve => { release = resolve; }) : Response.json({ models: ["current"] });
  });
  const item = { ...openAiItem("direct"), supportsCodexDaybreakModelSelection: true };
  const { root, container, rerender } = await mountSettings(item);
  const select = container.querySelector<HTMLButtonElement>('[aria-label="Daybreak Blue model"]')!;
  expect((await selectOptions(select)).map(o => o.value)).toEqual([""]);
  await rerender({ ...item, codexAccountMode: "pool" });
  expect(signals[0]?.aborted).toBe(true);
  await act(async () => { release(Response.json({ models: ["late"] })); });
  expect((await selectOptions(select)).map(o => o.value)).toEqual(["", "current"]);
  await act(async () => { root.unmount(); });
});

test("a confirmed mode change sends the exact standalone codexAccountMode patch", async () => {
  const { root, container, patches } = await mountSettings(openAiItem("pool"));
  const select = modeSelect(container);

  await chooseMode(select, "direct");

  expect(patches).toEqual([{ codexAccountMode: "direct" }]);
  expect(selectValue(select)).toBe("direct");
  expect(container.querySelector('[role="status"]')?.textContent).toContain("Account mode saved.");
  await act(async () => { root.unmount(); });
});

test("a dismissed consent dialog sends no patch and snaps the select back", async () => {
  const { root, container, patches } = await mountSettings(openAiItem("pool"));
  const select = modeSelect(container);

  await chooseMode(select, "direct", "dismiss");

  expect(patches).toHaveLength(0);
  expect(selectValue(select)).toBe("pool");
  await act(async () => { root.unmount(); });
});

test("a failed mode patch keeps the applied mode and announces the error", async () => {
  const { root, container } = await mountSettings(openAiItem("pool"), async () => ({ ok: false, error: "mode rejected" }));
  const select = modeSelect(container);

  await chooseMode(select, "direct");

  expect(selectValue(select)).toBe("pool");
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("mode rejected");
  await act(async () => { root.unmount(); });
});

test("the mode select is disabled while its own PATCH is in flight", async () => {
  let resolvePatch!: (result: { ok: boolean }) => void;
  const pending = new Promise<{ ok: boolean }>(resolve => {
    resolvePatch = resolve;
  });
  const { root, container } = await mountSettings(openAiItem(), async () => pending);
  const select = modeSelect(container);

  await chooseMode(select, "direct");
  expect(select.disabled).toBe(true);

  await act(async () => {
    resolvePatch({ ok: true });
    await pending;
  });
  expect(select.disabled).toBe(false);
  await act(async () => { root.unmount(); });
});

test("the mode select is disabled while an ordinary settings save is in flight", async () => {
  let resolveSave!: (result: { ok: boolean; error?: string }) => void;
  const pending = new Promise<{ ok: boolean; error?: string }>(resolve => {
    resolveSave = resolve;
  });
  const { root, container } = await mountSettings(openAiItem(), async () => pending);
  const note = container.querySelector<HTMLTextAreaElement>(".pwi-settings-textarea")!;

  await act(async () => {
    Object.getOwnPropertyDescriptor(testWindow.HTMLTextAreaElement.prototype, "value")!
      .set!.call(note, "changed");
    note.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
  });
  const saveButton = container.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary")!;
  expect(saveButton).toBeTruthy();
  await act(async () => {
    saveButton!.click();
    await Promise.resolve();
  });

  expect(modeSelect(container).disabled).toBe(true);
  await act(async () => {
    resolveSave({ ok: true });
    await pending;
  });
  expect(modeSelect(container).disabled).toBe(false);
  await act(async () => { root.unmount(); });
});

test("a mode-change config refresh does not wipe an unsaved draft", async () => {
  const { root, container, rerender } = await mountSettings(openAiItem("pool"));
  const note = container.querySelector<HTMLTextAreaElement>(".pwi-settings-textarea")!;

  await act(async () => {
    Object.getOwnPropertyDescriptor(testWindow.HTMLTextAreaElement.prototype, "value")!
      .set!.call(note, "draft");
    note.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
  });
  expect(container.querySelector(".pwi-settings-sticky-bar")).toBeTruthy();

  // Simulate the config refresh that follows a successful mode PATCH.
  await rerender(openAiItem("direct"));

  expect(container.querySelector<HTMLTextAreaElement>(".pwi-settings-textarea")!.value).toBe("draft");
  expect(container.querySelector(".pwi-settings-sticky-bar")).toBeTruthy();
  expect(selectValue(modeSelect(container))).toBe("direct");
  await act(async () => { root.unmount(); });
});

test("an account-mode deep link focuses the mode control when Settings mounts (#8501)", async () => {
  const { root, container } = await mountSettings(openAiItem("direct"), undefined, 1);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(document.activeElement).toBe(modeSelect(container));
  await act(async () => { root.unmount(); });
});

test("without a deep link the mode control does not steal focus", async () => {
  const { root, container } = await mountSettings(openAiItem("direct"));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(document.activeElement).not.toBe(modeSelect(container));
  await act(async () => { root.unmount(); });
});
