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

test("Classic can switch JEV quota rules off and preserves independent changes from a refresh", async () => {
  const editor = createEditor();
  const original = { ...baseline(["fast"]), strategy: "jev" as const, jevSubscriptionFallback: true };
  const routingSwitch = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => button.textContent === label)!;
  await editor.render(original);
  const subscriptionFallback = routingSwitch("Require confirmed exhaustion before paid fallback");
  const quotaPacing = routingSwitch("Adjust speed to projected quota");
  expect((subscriptionFallback.getAttribute("aria-checked") ?? subscriptionFallback.getAttribute("aria-pressed"))).toBe("true");
  expect((quotaPacing.getAttribute("aria-checked") ?? quotaPacing.getAttribute("aria-pressed"))).toBe("false");

  await act(async () => { subscriptionFallback.click(); });
  await editor.render({ ...original, jevQuotaPacing: true });
  expect((subscriptionFallback.getAttribute("aria-checked") ?? subscriptionFallback.getAttribute("aria-pressed"))).toBe("false");
  expect((quotaPacing.getAttribute("aria-checked") ?? quotaPacing.getAttribute("aria-pressed"))).toBe("true");
  await act(async () => { editor.save().click(); });
  expect(editor.writes[0]?.combo).toMatchObject({
    jevSubscriptionFallback: false,
    jevQuotaPacing: true,
    targets: [{ provider: "openai", model: "gpt-6.2-sol", speedTiers: ["fast"] }],
  });
  expect(editor.writes[0]?.combo).not.toHaveProperty("allowMeteredTargets");
});
