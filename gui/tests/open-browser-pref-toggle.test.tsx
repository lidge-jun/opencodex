import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OpenBrowserPrefToggle } from "../src/components/open-browser-pref-toggle";
import { LanguageProvider } from "../src/i18n/provider";
import { openBrowserRequestField } from "../src/oauth-open-browser-pref";

let dom: DomHarness;
let win: Window;
let root: Root;

afterEach(async () => {
  await dom.teardown(root);
});

beforeEach(() => {
  dom = installDom();
  win = dom.window;
});

test("browser-open preference is an accessible switch and persists the inverse choice", () => {
  const host = win.document.createElement("div");
  win.document.body.append(host);
  act(() => { root = dom.trackRoot(createRoot(host as unknown as HTMLElement)); root.render(<LanguageProvider><OpenBrowserPrefToggle /></LanguageProvider>); });
  const input = host.querySelector<HTMLInputElement>('input[role="switch"]')!;
  expect(input).toBeTruthy();
  expect(input.checked).toBe(false);
  expect(openBrowserRequestField()).toEqual({});
  const label = host.querySelector<HTMLLabelElement>(`label.open-browser-pref[for="${input.id}"]`)!;
  expect(label.textContent).toContain("Don't open a browser on the proxy machine");
  expect(win.document.getElementById(input.getAttribute("aria-labelledby")!)?.textContent).toBe("Don't open a browser on the proxy machine");
  expect(win.document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toContain("different browser profile");
  act(() => { label.click(); });
  expect(input.checked).toBe(true);
  expect(openBrowserRequestField()).toEqual({ openBrowser: false });
  act(() => { input.click(); });
  expect(input.checked).toBe(false);
  expect(openBrowserRequestField()).toEqual({ openBrowser: true });
});

test("false server default shows the don't-open switch on without inventing a local override", () => {
  const host = win.document.createElement("div");
  win.document.body.append(host);
  act(() => { root = dom.trackRoot(createRoot(host as unknown as HTMLElement)); root.render(<LanguageProvider><OpenBrowserPrefToggle serverDefault={false} /></LanguageProvider>); });
  const input = host.querySelector<HTMLInputElement>('input[role="switch"]')!;
  expect(input.checked).toBe(true);
  expect(openBrowserRequestField()).toEqual({});
  act(() => { input.click(); });
  expect(input.checked).toBe(false);
  expect(openBrowserRequestField()).toEqual({ openBrowser: true });
});
