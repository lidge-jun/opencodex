import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import ProviderDetails from "../src/components/provider-workspace/ProviderDetails";
import { LanguageProvider } from "../src/i18n/provider";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

/**
 * Regression: accountsFocusToken is a global counter. After a reveal for provider A,
 * selecting provider B must not open B's Accounts tab from the leftover token.
 */

let dom: DomHarness;
let win: Window;
let host: HTMLElement;
let root: Root | null = null;

function oauthItem(name: string): WorkspaceItem {
  return {
    name,
    adapter: "openai-chat",
    baseUrl: `https://${name}.invalid/v1`,
    authMode: "oauth",
    hasApiKey: false,
  };
}

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  win = dom.window;
  host = dom.host;
  Object.defineProperty(win, "event", { configurable: true, writable: true, value: undefined });
  dom.setFetch((async () => ({ ok: true, json: async () => ({}) }) as unknown as Response) as typeof fetch);
});

afterEach(async () => {
  try {
    await dom.unmount(root);
    root = null;
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        await new Promise<void>((r) => setTimeout(r, 0));
        await Promise.resolve();
      }
    });
  } finally {
    await dom.teardown();
  }
});

async function mountDetails(item: WorkspaceItem, focus: { token: number; provider: string | null }) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <ProviderDetails
          key={item.name}
          item={item}
          availableModels={[]}
          hasLiveModels={false}
          selectedModels={[]}
          modelRows={[]}
          modelRevision="accounts-focus-1"
          modelRowsReady={true}
          onOpenModels={() => {}}
          onDeselect={() => {}}
          apiBase=""
          accounts={[]}
          accountLoadState="ready"
          accountsFocusToken={focus.token}
          accountsFocusProvider={focus.provider}
        />
      </LanguageProvider>,
    );
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

function selectedTabId(): string | null {
  const selected = host.querySelector('[role="tab"][aria-selected="true"]');
  return selected?.id ?? null;
}

test("selecting provider B after A's focus request does not open B Accounts", async () => {
  // Leftover global token from a reveal for alpha — beta must ignore it.
  await mountDetails(oauthItem("beta"), { token: 3, provider: "alpha" });
  expect(selectedTabId()).toBe("pws-tab-overview");
});

test("the reveal target still opens Accounts on mount-time token", async () => {
  await mountDetails(oauthItem("alpha"), { token: 3, provider: "alpha" });
  expect(selectedTabId()).toBe("pws-tab-accounts");
});
