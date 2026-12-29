import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { ShadowCallFollowConversation } from "../src/pages/shadow-call-follow-conversation";
import type { ModelInfo } from "../src/pages/dashboard-shared";

let dom: DomHarness;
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
  root = null;
  dom = installDom({ createHost: true });
  testWindow = dom.window;
  host = dom.host;
});

afterEach(async () => {
  try {
    if (root) {
      const current = root;
      await act(async () => { current.unmount(); });
    }
  } finally {
    try {
      root = null;
    } finally {
      await dom.teardown();
    }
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
