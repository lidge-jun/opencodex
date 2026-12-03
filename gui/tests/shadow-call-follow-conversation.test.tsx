import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { ShadowCallFollowConversation } from "../src/pages/shadow-call-follow-conversation";
import type { ModelInfo } from "../src/pages/dashboard-shared";

const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], PropertyDescriptor | undefined>;
let testWindow: Window;
let host: HTMLElement;
let root: Root | null = null;

const models: ModelInfo[] = [
  { id: "claude-haiku-5-5", provider: "anthropic", namespaced: "anthropic/claude-haiku-5-5" },
  { id: "gpt-6-luna", provider: "openai", namespaced: "gpt-6-luna" },
  { id: "helpers", provider: "combo", namespaced: "combo/helpers" },
  { id: "hidden", provider: "hidden", namespaced: "hidden/hidden" },
];
const modelOptions = [
  { value: "anthropic/claude-haiku-5-5", label: "anthropic/claude-haiku-5-5" },
  { value: "gpt-6-luna", label: "gpt-6-luna" },
  { value: "combo/helpers", label: "combo/helpers" },
];

beforeEach(() => {
  previousGlobals = Object.fromEntries(
    globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  ) as typeof previousGlobals;
  root = null;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = testWindow.document.createElement("div") as unknown as HTMLElement;
  testWindow.document.body.appendChild(host as never);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
  }
  root = null;
  testWindow.close();
  for (const key of globals) {
    const descriptor = previousGlobals[key];
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** Feeds every emitted map back in, like the settings hook does after a save. */
function Controlled({ initial, changes }: { initial?: Record<string, string>; changes: Array<Record<string, string> | null> }) {
  const [value, setValue] = useState<Record<string, string> | null | undefined>(initial);
  return (
    <ShadowCallFollowConversation
      followConversation={value}
      models={models}
      modelOptions={modelOptions}
      onChange={next => { changes.push(next); setValue(next); }}
    />
  );
}

async function render(followConversation?: Record<string, string>) {
  const changes: Array<Record<string, string> | null> = [];
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <Controlled initial={followConversation} changes={changes} />
      </LanguageProvider>,
    );
  });
  return changes;
}

function trigger(provider: string): HTMLButtonElement {
  const button = host.querySelector(`button[role="combobox"][aria-label="Follow the chat's provider: ${provider}"]`);
  if (!button) throw new Error(`missing picker for ${provider}`);
  return button as HTMLButtonElement;
}

async function pick(provider: string, label: string) {
  await act(async () => { trigger(provider).click(); });
  const option = [...testWindow.document.querySelectorAll('[role="option"]')].find(node => node.textContent === label);
  if (!option) throw new Error(`missing option ${label}`);
  await act(async () => { (option as unknown as HTMLElement).click(); });
}

test("lists one picker per provider with an offered model", async () => {
  await render();
  expect(trigger("anthropic").textContent).toContain("Fixed target");
  expect(trigger("openai").textContent).toContain("Fixed target");
  expect(host.querySelector('[aria-label="Follow the chat\'s provider: hidden"]')).toBeNull();
  // Combo rows are offered as values but never become a provider key the API would reject.
  expect(host.querySelector('[aria-label="Follow the chat\'s provider: combo"]')).toBeNull();
});

test("successive edits keep the whole map, and clearing the last entry sends null", async () => {
  const changes = await render({ openai: "gpt-6-luna" });
  await pick("anthropic", "anthropic/claude-haiku-5-5");
  await pick("openai", "Fixed target");
  await pick("anthropic", "Fixed target");
  expect(changes).toEqual([
    { openai: "gpt-6-luna", anthropic: "anthropic/claude-haiku-5-5" },
    { anthropic: "anthropic/claude-haiku-5-5" },
    null,
  ]);
});
