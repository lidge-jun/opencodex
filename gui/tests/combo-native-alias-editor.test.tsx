import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import type { ComboItem } from "../src/combo-workspace-data";
import { DetailPanel } from "../src/components/combo-workspace-detail-panel";
import { LanguageProvider } from "../src/i18n/provider";

let dom: DomHarness;
let testWindow: Window;

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US" });
  testWindow = dom.window;
});

afterEach(async () => { await dom.teardown(); });

async function flushTimers() {
  await act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 0)); });
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
}

const target = [{ provider: "openai", model: "gpt-5", clientKey: "ct-native" }];
const providers = [{ name: "openai" }];
const models = [{ provider: "openai", id: "gpt-5" }];

async function renderPanel(baseline: ComboItem, isCreate: boolean, onSave: (item: ComboItem) => void) {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  await act(async () => {
    root = dom.trackRoot(createRoot(container));
    root.render(
      <LanguageProvider>
        <DetailPanel
          baseline={baseline}
          isCreate={isCreate}
          otherIds={[]}
          otherAliases={[]}
          providerMap={{ openai: {} }}
          providerQuotaStates={{ openai: "available" }}
          providers={providers}
          models={models}
          onSaved={() => {}}
          onSave={async item => { onSave(item); return { ok: true }; }}
          onDirtyChange={() => {}}
        />
      </LanguageProvider>,
    );
  });
  await flushTimers();
  return { container, root };
}

test("create exposes and saves nativeAlias plus displayName", async () => {
  const baseline: ComboItem = {
    id: "nova",
    model: "combo/nova",
    alias: null,
    nativeAlias: false,
    displayName: null,
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: null,
    targets: target,
  };
  let saved: ComboItem | undefined;
  const { container, root } = await renderPanel(baseline, true, item => { saved = item; });
  const alias = container.querySelector<HTMLInputElement>("#cwi-edit-alias")!;
  const nativeAlias = [...container.querySelectorAll<HTMLButtonElement>("button.switch-labeled")].find(button => button.textContent?.includes("Native OpenAI alias"))!;
  const displayName = container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!;
  expect(nativeAlias).toBeTruthy();
  expect(nativeAlias.getAttribute("role")).toBe("switch");
  expect(nativeAlias.getAttribute("aria-checked")).toBe("false");
  expect(displayName).toBeTruthy();
  await act(async () => {
    setInputValue(alias, "gpt-5.6-sol");
    nativeAlias.click();
  });
  const displayNameAfterToggle = container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!;
  await act(async () => { setInputValue(displayNameAfterToggle, "Nova Sol"); });
  const create = container.querySelector<HTMLButtonElement>("#cwi-edit-create");
  expect(create).toBeTruthy();
  await act(async () => { create!.click(); });
  expect(saved).toMatchObject({ alias: "gpt-5.6-sol", nativeAlias: true, displayName: "Nova Sol" });
  await act(async () => root.unmount());
  container.remove();
});

test("edit renders existing nativeAlias state and persists display-name changes", async () => {
  const baseline: ComboItem = {
    id: "nova",
    model: "gpt-5.6-sol",
    alias: "gpt-5.6-sol",
    nativeAlias: true,
    displayName: "Nova Sol",
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: null,
    targets: target,
  };
  let saved: ComboItem | undefined;
  const { container, root } = await renderPanel(baseline, false, item => { saved = item; });
  const nativeAlias = [...container.querySelectorAll<HTMLButtonElement>("button.switch-labeled")].find(button => button.textContent?.includes("Native OpenAI alias"))!;
  const displayName = container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!;
  expect(nativeAlias.getAttribute("role")).toBe("switch");
  expect(nativeAlias.getAttribute("aria-checked")).toBe("true");
  expect(displayName.value).toBe("Nova Sol");
  await act(async () => { setInputValue(displayName, "Nova Sol 2"); });
  const save = container.querySelector<HTMLButtonElement>("#cwi-edit-save");
  expect(save).toBeTruthy();
  await act(async () => { save!.click(); });
  expect(saved).toMatchObject({ nativeAlias: true, displayName: "Nova Sol 2" });
  await act(async () => root.unmount());
  container.remove();
});

test("edit clears native-alias metadata when alias leaves native family", async () => {
  const baseline: ComboItem = {
    id: "nova",
    model: "gpt-5.6-sol",
    alias: "gpt-5.6-sol",
    nativeAlias: true,
    displayName: "Nova Sol",
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: null,
    targets: target,
  };
  let saved: ComboItem | undefined;
  const { container, root } = await renderPanel(baseline, false, item => { saved = item; });
  const alias = container.querySelector<HTMLInputElement>("#cwi-edit-alias")!;
  await act(async () => { setInputValue(alias, "vendor/custom"); });
  const save = container.querySelector<HTMLButtonElement>("#cwi-edit-save");
  expect(save).toBeTruthy();
  await act(async () => { save!.click(); });
  expect(saved).toMatchObject({
    alias: "vendor/custom",
    model: "vendor/custom",
    nativeAlias: false,
    displayName: null,
  });
  await act(async () => root.unmount());
  container.remove();
});
