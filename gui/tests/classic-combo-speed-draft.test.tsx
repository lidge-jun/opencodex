import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { parseComboList, toPutBody, type ComboItem } from "../src/combo-workspace-data";
import { LanguageProvider } from "../src/i18n/provider";

// Apply the same Classic-over-shared resolution as the production bundle.
const classicRoot = join(import.meta.dir, "../classic/src");
const sharedRoot = join(import.meta.dir, "../src");
Bun.plugin({
  name: "classic-combo-editor-overlay",
  setup(build) {
    build.onLoad({ filter: /gui[\\/]classic[\\/]src[\\/].*\.tsx$/ }, ({ path }) => {
      const contents = readFileSync(path, "utf8").replace(/(from\s+["'])(\.[^"']+)(["'])/g, (_match, prefix: string, specifier: string, quote: string) => {
        const shared = join(sharedRoot, path.slice(classicRoot.length + 1), "..", specifier);
        for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
          const candidate = shared + suffix;
          const classic = join(classicRoot, candidate.slice(sharedRoot.length + 1));
          if (existsSync(classic)) return prefix + classic.replaceAll("\\", "/") + quote;
          if (existsSync(candidate)) return prefix + candidate.replaceAll("\\", "/") + quote;
        }
        throw new Error(`Cannot resolve classic import ${specifier} from ${path}`);
      });
      return { contents, loader: "tsx" };
    });
  },
});

const { DetailPanel } = await import("../classic/src/components/combo-workspace-detail-panel");
const keys = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let descriptors: Array<PropertyDescriptor | undefined>;
let windowFixture: Window;
let root: Root;

beforeEach(async () => {
  descriptors = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  windowFixture = new Window({ url: "http://localhost/classic/#models/combos" });
  windowFixture.localStorage.setItem("ocx-lang", "en");
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : Reflect.get(windowFixture, key),
    });
  }
  const { createRoot } = await import("react-dom/client");
  root = createRoot(windowFixture.document.body as unknown as HTMLElement);
});

afterEach(async () => {
  await act(async () => root.unmount());
  windowFixture.close();
  keys.forEach((key, index) => {
    const descriptor = descriptors[index];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  });
});

function createEditor() {
  const writes: ReturnType<typeof toPutBody>[] = [];
  const render = (baseline: ComboItem) => act(async () => root.render(
    <LanguageProvider>
      <DetailPanel baseline={baseline} otherIds={[]} otherAliases={[]} providers={[{ name: "openai" }]}
        providerMap={{ openai: {} }} providerQuotaStates={{ openai: "available" }}
        models={[{ provider: "openai", id: "gpt-6.2-sol" }]} onSaved={() => {}} onDirtyChange={() => {}}
        onSave={async (item, _isCreate, _renameFrom, stored) => {
          writes.push(toPutBody(item, { stored }));
          return { ok: true };
        }} />
    </LanguageProvider>,
  ));
  const alias = () => document.querySelector<HTMLInputElement>("#cwi-edit-alias")!;
  const setAlias = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(windowFixture.HTMLInputElement.prototype, "value")!.set!.call(alias(), value);
    alias().dispatchEvent(new windowFixture.Event("input", { bubbles: true }));
  });
  const save = () => document.querySelector<HTMLButtonElement>("#cwi-edit-save")!;
  return { writes, render, alias, setAlias, save };
}

function baseline(speedTiers: string[], alias?: string) {
  const [item] = parseComboList({ combos: [{
    id: "mixed", alias, strategy: "failover", revision: "baseline-revision",
    targets: [{ provider: "openai", model: "gpt-6.2-sol", speedTiers }],
  }] });
  return item!;
}

test("Classic keeps an unsaved alias when only the saved speed permission changes", async () => {
  const editor = createEditor();
  await editor.render(baseline(["fast"]));
  await editor.setAlias("local-alias");
  await editor.render(baseline([]));
  expect(editor.alias().value).toBe("local-alias");
  expect(editor.save().disabled).toBe(false);
  await act(async () => { editor.save().click(); });
  expect(editor.writes).toHaveLength(1);
  expect(editor.writes[0]).toMatchObject({
    ifRevision: "baseline-revision",
    combo: { alias: "local-alias", targets: [{ provider: "openai", model: "gpt-6.2-sol", speedTiers: [] }] },
  });
});

test("Classic preserves a conflicting draft until the editor chooses which value to save", async () => {
  const editor = createEditor();
  await editor.render(baseline(["fast"]));
  await editor.setAlias("local-alias");
  await editor.render(baseline([], "remote-alias"));
  expect(editor.alias().value).toBe("local-alias");
  expect(editor.save().disabled).toBe(true);
  const notice = document.querySelector('.notice[role="status"]');
  expect(notice?.textContent).toContain("alias");
  const keepDraft = [...notice!.querySelectorAll("button")].find(button => button.textContent === "Keep my draft")!;
  await act(async () => { keepDraft.click(); });
  expect(editor.save().disabled).toBe(false);
  await act(async () => { editor.save().click(); });
  expect(editor.writes[0]?.combo.alias).toBe("local-alias");
  expect(editor.writes[0]?.combo.targets[0]?.speedTiers).toEqual([]);
});

test("Classic creates a JEV combo with the shared policies and reads the settings back", async () => {
  const { default: ComboWorkspace } = await import("../classic/src/components/ComboWorkspace");
  const writes: ReturnType<typeof toPutBody>[] = [];
  await act(async () => root.render(<LanguageProvider>
    <ComboWorkspace combos={[]} providers={[{ name: "local" }]} providerQuotaStates={{}}
      models={[{ provider: "local", id: "gpt-6-astra" }]} adding addIntent="jev-auto"
      onRefresh={() => {}} onAdd={() => {}} onCloseAdd={() => {}} onCreated={() => {}}
      onRemove={async () => ({ ok: true })}
      onSave={async (item, isCreate, _rename, stored) => {
        expect(isCreate).toBe(true);
        expect(stored).toBeNull();
        writes.push(toPutBody(item, { stored }));
        return { ok: true };
      }} />
  </LanguageProvider>));
  const click = (selector: string) => act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
  await click("dialog .cwi-policies summary");
  await click('dialog .cwi-policies [role=switch][aria-label="Send advisory quota levels to JEV"]');
  await click("dialog .cwi-modal-actions .btn-primary");
  expect(writes[0]?.combo.decisionQuotaSignals).toBe(true);
  const [saved] = parseComboList({ combos: [{ id: writes[0]!.id, ...writes[0]!.combo }] });
  await createEditor().render(saved!);
  expect(document.querySelector('.cwi-policies [aria-label="Send advisory quota levels to JEV"]')?.getAttribute("aria-checked")).toBe("true");
});

test("Classic resets advanced settings without changing the rest of the combo", async () => {
  const editor = createEditor();
  await editor.render({
    ...baseline(["fast"], "my-alias"), strategy: "jev", capabilityPolicy: "union", contextWindowPolicy: "max",
    decisionQuotaSignals: true, decisionQuotaTiers: { limited: 75 }, jevSubscriptionFallback: true,
    jevEffortMode: "client", cooldownReprobe: { enabled: true, intervalMs: 1800 },
  });
  const strategy = (name: string) => act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(row => row.textContent === name)!.click();
  });
  await strategy("Failover");
  const reset = [...document.querySelectorAll("button")].find(button => button.textContent === "Reset all advanced routing settings")!;
  await act(async () => { reset.click(); });
  await strategy("JEV");
  await act(async () => { editor.save().click(); });
  expect(editor.writes[0]?.combo).toMatchObject({
    alias: "my-alias", strategy: "jev", capabilityPolicy: "intersection", contextWindowPolicy: "min",
    decisionQuotaSignals: null, decisionQuotaTiers: null, jevSubscriptionFallback: null,
    jevEffortMode: "decide", cooldownReprobe: { enabled: false },
  });
});

test("Classic handles a mixed adaptive union without hiding valid images or default effort", async () => {
  const item: ComboItem = {
    ...baseline([]), capabilityPolicy: "union", reasoningEffortMode: "adaptive", defaultEffort: "xhigh",
    targets: [{ provider: "local", model: "photo" }, { provider: "local", model: "audio" }],
  };
  await act(async () => root.render(<LanguageProvider>
    <DetailPanel baseline={item} otherIds={[]} otherAliases={[]} providers={[{ name: "local" }]}
      providerMap={{ local: {} }} providerQuotaStates={{}} models={[
        { provider: "local", id: "photo", reasoningEfforts: ["low"], inputModalities: ["image", "text"] },
        { provider: "local", id: "audio", reasoningEfforts: ["xhigh"], inputModalities: ["audio"] },
      ]} onSaved={() => {}} onDirtyChange={() => {}} onSave={async () => ({ ok: true })} />
  </LanguageProvider>));
  expect(document.querySelector('[aria-label="Image / multimodal"]')?.getAttribute("aria-pressed")).toBe("true");
  const effort = document.querySelector<HTMLSelectElement>('select[aria-label="Default reasoning"]')!;
  expect([...effort.options].map(option => option.value)).toEqual(["", "low", "xhigh"]);
  expect(effort.selectedOptions[0]?.textContent).toBe("xhigh");
});
