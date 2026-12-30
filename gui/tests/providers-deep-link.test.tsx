import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, useEffect, useState } from "react";
import type { Root } from "react-dom/client";
import { useProviderSettingsDeepLink } from "../src/pages/providers-deep-link";
import { recordProviderTab } from "../src/protocol-deep-links";

let dom: DomHarness;
let testWindow: Window;

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#providers?provider=beta", omit: ["localStorage"] });
  testWindow = dom.window;
});

afterEach(async () => { await dom.teardown(); });

type Snapshot = { selected: string | null; token: number; provider: string | null; tab?: string; field?: string | null };

async function mount(names: string[] | null, onAccounts?: (name: string, choose: (name: string | null) => void) => void) {
  const seen: Snapshot[] = [];
  let choose!: (name: string | null) => void;
  function Harness({ providerNames }: { providerNames: string[] | null }) {
    const [selected, setSelected] = useState<string | null>(null);
    useEffect(() => { choose = setSelected; }, []);
    const focus = useProviderSettingsDeepLink(
      providerNames,
      selected,
      setSelected,
      onAccounts ? name => onAccounts(name, setSelected) : undefined,
    );
    seen.push({ selected, ...focus });
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  await act(async () => {
    root = dom.trackRoot(createRoot(container));
    root.render(<Harness providerNames={names} />);
  });
  return {
    last: () => seen[seen.length - 1]!,
    rerender: (next: string[] | null) => act(async () => { root.render(<Harness providerNames={next} />); }),
    choose: (name: string | null) => act(async () => { choose(name); }),
    unmount: () => act(async () => { root.unmount(); }),
  };
}

async function hash(next: string) {
  await act(async () => {
    const previous = testWindow.location.hash;
    testWindow.location.hash = next;
    // A changed location emits its own hashchange in browsers and Happy DOM. Dispatching
    // another one raced that native task and occasionally applied one navigation twice.
    // Only an unchanged hash needs the explicit re-application event used by production.
    if (testWindow.location.hash === previous) {
      testWindow.dispatchEvent(new testWindow.HashChangeEvent("hashchange"));
    }
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

test("a provider link selects that provider and focuses its settings", async () => {
  const view = await mount(["alpha", "beta"]);
  expect(view.last()).toMatchObject({ selected: "beta", provider: "beta" });
  expect(view.last().token).toBeGreaterThan(0);
  await view.unmount();
});

test("a link waits for the provider list and ignores a name that never appears", async () => {
  const view = await mount(null);
  expect(view.last()).toMatchObject({ selected: null, token: 0 });
  await view.rerender(["alpha"]);
  expect(view.last()).toMatchObject({ selected: null, token: 0 });
  await view.rerender(["alpha", "beta"]);
  expect(view.last()).toMatchObject({ selected: "beta", provider: "beta" });
  await view.unmount();
});

test("Back/Forward to another provider link re-applies it", async () => {
  const view = await mount(["alpha", "beta"]);
  const first = view.last().token;
  await hash("providers?provider=alpha");
  expect(view.last()).toMatchObject({ selected: "alpha", provider: "alpha" });
  expect(view.last().token).toBeGreaterThan(first);
  await hash("providers?provider=beta");
  expect(view.last()).toMatchObject({ selected: "beta", provider: "beta" });
  await view.unmount();
});

test("the tab on screen is named in the address and a reload reopens it", async () => {
  const view = await mount(["alpha", "beta"]);
  await view.choose("alpha");
  await act(async () => { recordProviderTab("alpha", "models", true); });
  expect(testWindow.location.hash).toBe("#providers?provider=alpha&tab=models");
  await view.unmount();
  const reloaded = await mount(["alpha", "beta"]);
  expect(reloaded.last()).toMatchObject({ selected: "alpha", provider: "alpha", tab: "models" });
  await reloaded.unmount();
});

test("recording the tab a link already opened keeps that link", async () => {
  testWindow.location.hash = "providers?provider=openai&focus=account-mode";
  recordProviderTab("openai", "settings", true);
  expect(testWindow.location.hash).toBe("#providers?provider=openai&focus=account-mode");
  testWindow.location.hash = "models";
  recordProviderTab("openai", "accounts", true);
  expect(testWindow.location.hash).toBe("#models");
});

test("a link to a missing Accounts tab is corrected without a new history entry", () => {
  testWindow.location.hash = "providers?provider=alpha&tab=accounts";
  const entries = testWindow.history.length;
  recordProviderTab("alpha", "overview", false);
  expect(testWindow.location.hash).toBe("#providers?provider=alpha&tab=overview");
  expect(testWindow.history.length).toBe(entries);
  recordProviderTab("alpha", "models", false);
  expect(testWindow.history.length).toBe(entries + 1);
});

test("leaving a provider spends its link, so choosing it again does not reopen that tab", async () => {
  testWindow.location.hash = "providers?provider=alpha&tab=usage";
  const view = await mount(["alpha", "beta"]);
  expect(view.last()).toMatchObject({ provider: "alpha", tab: "usage" });
  await view.choose(null);
  await view.choose("alpha");
  expect(view.last()).toMatchObject({ selected: "alpha", token: 0, provider: null });
  await view.unmount();
});

test("the overview and its address follow each other", async () => {
  const view = await mount(["alpha", "beta"]);
  await view.choose(null);
  expect(testWindow.location.hash).toBe("#providers");
  await hash("providers?provider=alpha&tab=usage");
  expect(view.last()).toMatchObject({ selected: "alpha", tab: "usage" });
  await hash("providers");
  expect(view.last().selected).toBeNull();
  await view.unmount();
});

test("an accounts link opens Accounts through onAccounts and never also focuses Settings", async () => {
  const opened: string[] = [];
  const view = await mount(["alpha", "beta"], (name, select) => { opened.push(name); select(name); });
  const settingsToken = view.last().token;
  await hash("providers?provider=alpha&tab=accounts");
  expect(opened).toEqual(["alpha"]);
  expect(view.last()).toMatchObject({ selected: "alpha", token: 0, provider: null });
  // The link stays in the URL, so following it again can re-apply it.
  expect(testWindow.location.hash).toBe("#providers?provider=alpha&tab=accounts");
  await hash("providers?provider=alpha&tab=accounts");
  expect(opened).toEqual(["alpha", "alpha"]);
  // A later settings link is a fresh Settings request again.
  await hash("providers?provider=beta");
  expect(view.last()).toMatchObject({ selected: "beta", provider: "beta" });
  expect(view.last().token).toBeGreaterThan(settingsToken);
  await view.unmount();
});

test("without onAccounts an accounts link falls back to the Settings behavior", async () => {
  const view = await mount(["alpha", "beta"]);
  await hash("providers?provider=alpha&tab=accounts");
  expect(view.last()).toMatchObject({ selected: "alpha", provider: "alpha" });
  expect(view.last().token).toBeGreaterThan(0);
  await view.unmount();
});

test("an account-mode link focuses Settings and names the account-mode field (#8501)", async () => {
  const view = await mount(["alpha", "openai"]);
  await hash("providers?provider=openai&focus=account-mode");
  expect(view.last()).toMatchObject({ selected: "openai", provider: "openai", field: "account-mode" });
  expect(view.last().token).toBeGreaterThan(0);
  await hash("providers?provider=alpha");
  expect(view.last()).toMatchObject({ selected: "alpha", provider: "alpha", field: null });
  await view.unmount();
});

test("an accounts link wins over a focus field in the same hash", async () => {
  const opened: string[] = [];
  const view = await mount(["alpha", "openai"], (name, select) => { opened.push(name); select(name); });
  await hash("providers?provider=openai&tab=accounts&focus=account-mode");
  expect(opened).toEqual(["openai"]);
  expect(view.last()).toMatchObject({ selected: "openai", token: 0, provider: null, field: null });
  await view.unmount();
});

test("moving to another provider drops the focus field with the rest of the link", async () => {
  const view = await mount(["alpha", "openai"]);
  await hash("providers?provider=openai&focus=account-mode");
  await view.choose("alpha");
  await act(async () => { recordProviderTab("alpha", "settings", true); });
  expect(testWindow.location.hash).toBe("#providers?provider=alpha&tab=settings");
  await view.unmount();
});
