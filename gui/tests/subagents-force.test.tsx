import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, StrictMode } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { en } from "../src/i18n/en";
import SubagentForceControl from "../src/components/subagents-workspace/SubagentForceControl";
import { chooseOption, selectOptions, selectOptionValues, selectTrigger, selectValue } from "./helpers/custom-select";

let root: Root | undefined;
let host: HTMLElement;
let window: Window;
let force: string | null;
let fail: boolean;
let gate: Promise<void> | undefined;
let writes: unknown[];
let dom: DomHarness;

beforeEach(async () => {
  dom = installDom({ url: "http://localhost", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage"], saveGlobals: ["fetch"], createHost: true });
  window = dom.window;
  host = dom.host;
  force = null;
  fail = false;
  gate = undefined;
  writes = [];
  dom.setFetch((async (_url: unknown, init?: RequestInit) => {
      if (init?.method === "PUT") {
        writes.push(JSON.parse(String(init.body)));
        if (gate) await gate;
        if (fail) return Response.json({ error: "fixture failure" }, { status: 500 });
        force = (writes.at(-1) as { force: string | null }).force;
        return Response.json({ force });
      }
      return Response.json({ force, forceAvailable: ["combo/other", "combo/featured", "combo/other"], forceStatus: {
        targetValid: force !== "retired/model", version: "2.1.256", support: "unsupported", settingsOverride: true, settingsReadable: true,
      } });
    }) as typeof fetch);
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
});
afterEach(async () => {
  await dom.teardown(root);
  root = undefined;
});
async function render(apiBase = "") {
  await act(async () => { root!.render(<LanguageProvider><SubagentForceControl key={apiBase} apiBase={apiBase} roster={["retired/model", "combo/featured"]} /></LanguageProvider>); });
}
function toggle() { return host.querySelector('button[role="switch"]') as HTMLButtonElement; }
/** The model picker: the app's Select (ui.tsx), never a native select. */
function picker() { return selectTrigger(host, "[role=combobox]"); }
async function select(value: string) {
  await chooseOption(picker(), value);
}

test("default off requires a model; labeled controls save enable and clear", async () => {
  await render();
  expect(toggle().disabled).toBe(true);
  expect(toggle().getAttribute("aria-label")).toBe(en["sub.forceTitle"]);
  expect(host.querySelector("label")?.textContent).toContain(en["sub.forceModel"]);
  expect(picker().getAttribute("aria-label")).toBe(en["sub.forceModel"]);
  // "Choose a model" stays listed but not choosable, like the native disabled placeholder.
  expect(await selectOptions(picker())).toEqual([
    { value: "", label: en["sub.forceChoose"], disabled: true },
    { value: "combo/featured", label: "combo/featured", disabled: false },
    { value: "combo/other", label: "combo/other", disabled: false },
  ]);
  await select("combo/featured");
  await act(async () => toggle().click());
  expect(writes).toEqual([{ force: "combo/featured" }]);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain(en["sub.forceSaved"]);
  expect(host.textContent).toContain(en["sub.forceOld"]);
  expect(host.textContent).toContain(en["sub.forceOverride"]);
  expect(host.textContent).toContain(en["sub.forceHelp"]);
  await act(async () => toggle().click());
  expect(writes.at(-1)).toEqual({ force: null });
});

test("the long help sits behind a closed '?' and the committed pin feeds the page summary", async () => {
  const seen: Array<string | null | undefined> = [];
  await act(async () => {
    root!.render(<LanguageProvider><SubagentForceControl apiBase="" roster={["combo/featured"]} onForceChange={value => { seen.push(value); }} /></LanguageProvider>);
  });
  const help = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  const panel = window.document.getElementById(help.getAttribute("aria-controls")!) as unknown as HTMLElement;
  expect(help.getAttribute("aria-expanded")).toBe("false");
  expect(panel.hidden).toBe(true);
  expect(panel.textContent).toContain(en["sub.forceScope"]);
  await act(async () => help.click());
  expect(panel.hidden).toBe(false);
  expect(seen.at(-1)).toBeNull();
  await select("combo/featured");
  await act(async () => toggle().click());
  expect(seen.at(-1)).toBe("combo/featured");
});

test("invalid persisted target remains visible and can be cleared", async () => {
  force = "retired/model";
  await render();
  expect(selectValue(picker())).toBe(force!);
  expect(host.textContent).toContain(en["sub.forceInvalid"]);
  expect(toggle().disabled).toBe(false);
  await act(async () => toggle().click());
  expect(writes).toEqual([{ force: null }]);
});

test("failed save leaves committed selection intact and in-flight writes disable controls", async () => {
  force = "combo/featured"; fail = true;
  await render();
  let release!: () => void;
  gate = new Promise(resolve => { release = resolve; });
  await select("combo/other");
  expect(toggle().disabled).toBe(true);
  expect(picker().disabled).toBe(true);
  await act(async () => { release(); await gate; });
  expect(selectValue(picker())).toBe("combo/featured");
  expect(host.textContent).toContain(en["sub.saveFailed"]);
  expect(host.textContent).not.toContain(en["sub.forceSaved"]);
});

test.each(["resolve", "reject"] as const)("cancelled load body %s cannot update a replayed effect or finish its loading state", async outcome => {
  const reads: Array<{ signal: AbortSignal; resolve: (body: string) => void; reject: (error: Error) => void }> = [];
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: async (_url: unknown, init: RequestInit) => {
    const response = Response.json({});
    const body = new Promise<string>((resolve, reject) => { reads.push({ signal: init.signal!, resolve, reject }); });
    response.text = () => body;
    return response;
  } });
  await act(async () => {
    root!.render(<StrictMode><LanguageProvider><SubagentForceControl apiBase="" roster={[]} /></LanguageProvider></StrictMode>);
  });
  expect(reads).toHaveLength(2);
  expect(reads[0]!.signal.aborted).toBe(true);
  expect(reads[1]!.signal.aborted).toBe(false);
  await act(async () => {
    if (outcome === "resolve") reads[0]!.resolve(JSON.stringify({ force: "retired/model", forceAvailable: ["retired/model"] }));
    else reads[0]!.reject(new Error("cancelled body"));
  });
  expect(selectValue(picker())).toBe("");
  expect(picker().textContent).not.toContain("retired/model");
  expect(host.textContent).not.toContain(en["sub.loadFail"]);
  expect(toggle().disabled).toBe(true);
  expect(picker().disabled).toBe(true);
  await act(async () => { reads[1]!.resolve(JSON.stringify({ force: "combo/featured", forceAvailable: ["combo/featured"] })); });
  expect(selectValue(picker())).toBe("combo/featured");
  expect(toggle().disabled).toBe(false);
  expect(picker().disabled).toBe(false);
  // The cancelled body's target never reached the list.
  expect(await selectOptionValues(picker())).not.toContain("retired/model");
});
