import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SidebarNav } from "../src/components/sidebar-nav";
import { SidebarRailFoot } from "../src/components/sidebar-rail-foot";
import { LanguageProvider } from "../src/i18n/provider";
import type { Page } from "../src/app-routing";
import type { TFn } from "../src/i18n/shared";

const globals = [
  "document",
  "window",
  "navigator",
  "HTMLElement",
  "Element",
  "localStorage",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

let previous: Record<string, unknown>;
let win: Window;
let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)]));
  win = new Window({ url: "http://localhost/" });
  for (const key of globals) {
    const value = key === "IS_REACT_ACT_ENVIRONMENT"
      ? true
      : key === "requestAnimationFrame" || key === "cancelAnimationFrame"
        ? win[key].bind(win)
        : Reflect.get(win, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  if (root) {
    const current = root;
    await act(async () => current.unmount());
    root = null;
  }
  win.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
  }
});

const frame = () => new Promise<void>(resolve => setTimeout(resolve, 25));

test("collapsed rail styles keep the sidebar mounted and define the left active indicator", () => {
  const titlebarCss = readFileSync(new URL("../src/components/app-titlebar.css", import.meta.url), "utf8");
  const themeCss = readFileSync(new URL("../src/design/theme.css", import.meta.url), "utf8");
  const railCss = readFileSync(new URL("../src/styles/sidebar-rail.css", import.meta.url), "utf8");

  expect(titlebarCss).toContain("--sidebar-rail: 56px");
  expect(titlebarCss).toContain("grid-template-columns: var(--sidebar-rail, 56px) minmax(0, 1fr)");
  expect(titlebarCss).not.toContain(".app--nav-collapsed .sidebar { display: none; }");

  expect(themeCss).toContain('@import "../styles/sidebar-rail.css" layer(bridge);');
  expect(railCss).toContain(".app:not(.app--macos).app--nav-collapsed .sidebar-top");
  expect(railCss).toContain("justify-content: center;");
  expect(railCss).toContain(".app--nav-collapsed .nav-entry:has(.nav-item.active)::before");
  expect(railCss).toContain("background: var(--ocx-highlight)");
});

test("SidebarNav collapsed mode opens Fine-tuning flyout, navigates, and restores focus on Escape", async () => {
  const navigated: Page[] = [];
  const t: TFn = ((key: string) => key) as TFn;

  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SidebarNav
          activeGroupId="proxy"
          pageLabel={p => p}
          pageAvailable={() => true}
          onNavigate={p => navigated.push(p)}
          onReveal={() => {}}
          desktopShell={false}
          collapsed
          t={t}
        />
      </LanguageProvider>,
    );
  });

  const ftBtn = host.querySelector<HTMLButtonElement>(".nav-tier-toggle--rail")!;
  expect(ftBtn).not.toBeNull();
  expect(ftBtn.className).toContain("active");
  expect(ftBtn.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector(".nav-tier-rail-caret")).not.toBeNull();
  expect(document.body.querySelector('[role="menu"]')).toBeNull();

  await act(async () => {
    ftBtn.click();
    await frame();
  });

  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
  expect(menu).not.toBeNull();
  expect(menu.classList.contains("ui-v2")).toBe(false);
  expect(ftBtn.getAttribute("aria-expanded")).toBe("true");
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(items.map(el => el.getAttribute("data-group"))).toEqual(["proxy", "advisor", "advanced"]);

  await act(async () => {
    win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await frame();
  });
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(ftBtn);

  await act(async () => {
    ftBtn.click();
    await frame();
  });
  const advisorItem = document.body.querySelector<HTMLButtonElement>('[role="menuitem"][data-group="advisor"]')!;
  await act(async () => {
    advisorItem.click();
    await frame();
  });
  expect(navigated).toEqual(["advisor"]);
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(ftBtn);
});

test("SidebarRailFoot renders popovers, update dot, and conditional expand toggle", async () => {
  let expanded = 0;

  await act(async () => {
    root = createRoot(host);
    root.render(
      <SidebarRailFoot
        proxyControls={<div data-testid="proxy-body">Proxy panel</div>}
        footerControls={<div data-testid="more-body">Footer panel</div>}
        proxyOnline
        stopping={false}
        restarting={false}
        proxyLabel="Proxy actions"
        proxyTitle="Online · 2h 4m"
        moreLabel="Preferences & links"
        updateAvailable
        updateLabel="Update available: v2.101.0"
        showExpandButton
        expandLabel="Expand sidebar"
        onExpand={() => { expanded++; }}
      />,
    );
  });

  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>(".sidebar-rail-foot-btn"));
  expect(buttons).toHaveLength(3);
  expect(buttons[0]!.querySelector(".bg-success")).not.toBeNull();
  expect(buttons[1]!.querySelector(".sidebar-orb-dot")).not.toBeNull();

  await act(async () => {
    buttons[0]!.click();
  });
  expect(document.body.querySelector('[role="dialog"]')?.classList.contains("ui-v2")).toBe(false);
  expect(document.body.querySelector('[data-testid="proxy-body"]')).not.toBeNull();
  expect(document.body.querySelector('[data-testid="more-body"]')).toBeNull();

  await act(async () => {
    buttons[1]!.click();
  });
  expect(document.body.querySelector('[data-testid="proxy-body"]')).toBeNull();
  expect(document.body.querySelector('[data-testid="more-body"]')).not.toBeNull();

  await act(async () => {
    buttons[2]!.click();
  });
  expect(expanded).toBe(1);

  await act(async () => {
    root!.render(
      <SidebarRailFoot
        proxyControls={<div data-testid="proxy-body">Proxy panel</div>}
        footerControls={<div data-testid="more-body">Footer panel</div>}
        proxyOnline={false}
        stopping={false}
        restarting={false}
        proxyLabel="Proxy actions"
        proxyTitle="Offline"
        moreLabel="Preferences & links"
        updateAvailable={false}
        showExpandButton={false}
        expandLabel="Expand sidebar"
        onExpand={() => { expanded++; }}
      />,
    );
  });
  const macButtons = Array.from(host.querySelectorAll<HTMLButtonElement>(".sidebar-rail-foot-btn"));
  expect(macButtons).toHaveLength(2);
  expect(macButtons[0]!.querySelector(".bg-fg-subtle")).not.toBeNull();
  expect(macButtons[1]!.querySelector(".sidebar-orb-dot")).toBeNull();
});

test("Fine-tuning flyout items use tabIndex=-1 and support Tab and Shift+Tab exit", async () => {
  const t: TFn = ((key: string) => key) as TFn;

  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <div>
          <SidebarNav
            activeGroupId="proxy"
            pageLabel={p => p}
            pageAvailable={() => true}
            onNavigate={() => {}}
            onReveal={() => {}}
            desktopShell={false}
            collapsed
            t={t}
          />
          <button type="button" data-testid="after-nav">After</button>
        </div>
      </LanguageProvider>,
    );
  });

  const ftBtn = host.querySelector<HTMLButtonElement>(".nav-tier-toggle--rail")!;
  const afterBtn = host.querySelector<HTMLButtonElement>('[data-testid="after-nav"]')!;

  // Open via keyboard/Enter equivalent (detail === 0 -> focuses active item)
  await act(async () => {
    ftBtn.click();
    await frame();
  });
  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
  expect(items.every(item => item.tabIndex === -1)).toBe(true);
  expect(document.activeElement).toBe(items[0]);

  await act(async () => {
    items[0]!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }) as unknown as Event);
    await frame();
  });
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(afterBtn);

  await act(async () => {
    ftBtn.click();
    await frame();
  });
  const itemAgain = document.body.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  await act(async () => {
    itemAgain.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    await frame();
  });
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(ftBtn);
});

test("SidebarRailFoot focuses panel contents on open and yields Escape to child controls", async () => {
  let preventChildEscape = true;

  await act(async () => {
    root = createRoot(host);
    root.render(
      <SidebarRailFoot
        proxyControls={<div data-testid="proxy-empty">No focusable children</div>}
        footerControls={(
          <div>
            <button type="button" disabled data-testid="disabled-btn">Disabled</button>
            <button
              type="button"
              data-testid="child-escape-btn"
              onKeyDown={event => {
                if (event.key === "Escape" && preventChildEscape) {
                  event.preventDefault();
                  preventChildEscape = false;
                }
              }}
            >
              Language
            </button>
          </div>
        )}
        proxyOnline
        stopping={false}
        restarting={false}
        proxyLabel="Proxy actions"
        proxyTitle="Online"
        moreLabel="Preferences & links"
        updateAvailable={false}
        showExpandButton={false}
        expandLabel="Expand sidebar"
        onExpand={() => {}}
      />,
    );
  });

  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>(".sidebar-rail-foot-btn"));

  // Panel with no enabled controls falls back to focusing the dialog container
  await act(async () => {
    buttons[0]!.click();
    await frame();
  });
  const proxyDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(proxyDialog.tabIndex).toBe(-1);
  expect(document.activeElement).toBe(proxyDialog);

  // Opening More focuses the first enabled control (skipping disabled button)
  await act(async () => {
    buttons[1]!.click();
    await frame();
  });
  const childBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="child-escape-btn"]')!;
  expect(document.activeElement).toBe(childBtn);

  // First Escape is defaultPrevented by the child control, so the panel stays open
  await act(async () => {
    childBtn.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    await frame();
  });
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

  // Second Escape is unhandled by child, so footer panel closes and restores trigger focus
  await act(async () => {
    childBtn.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    await frame();
  });
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(buttons[1]);
});

test("Fine-tuning flyout re-selection and pointer click restore trigger focus without lingering tooltip", async () => {
  const navigated: Page[] = [];
  const t: TFn = ((key: string) => key) as TFn;

  await act(async () => {
    root = createRoot(host);
    root.render(
      <LanguageProvider>
        <SidebarNav
          activeGroupId="proxy"
          pageLabel={p => p}
          pageAvailable={() => true}
          onNavigate={p => navigated.push(p)}
          onReveal={() => {}}
          desktopShell={false}
          collapsed
          t={t}
        />
      </LanguageProvider>,
    );
  });

  const ftBtn = host.querySelector<HTMLButtonElement>(".nav-tier-toggle--rail")!;

  // Re-selecting the already-active Fine-tuning item restores trigger focus
  await act(async () => {
    ftBtn.click();
    await frame();
  });
  const activeProxyItem = document.body.querySelector<HTMLButtonElement>('[role="menuitem"][data-group="proxy"]')!;
  expect(activeProxyItem.getAttribute("aria-current")).toBe("page");
  await act(async () => {
    activeProxyItem.click();
    await frame();
  });
  expect(navigated).toEqual(["dashboard"]);
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(ftBtn);

  // Pointer activation restores trigger focus without leaving a focus-triggered tooltip open
  await act(async () => {
    ftBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }) as unknown as Event);
    await frame();
  });
  const advisorItem = document.body.querySelector<HTMLButtonElement>('[role="menuitem"][data-group="advisor"]')!;
  await act(async () => {
    advisorItem.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }) as unknown as Event);
    await frame();
  });
  expect(navigated).toEqual(["dashboard", "advisor"]);
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(ftBtn);
  expect(document.body.querySelector('[role="tooltip"]')).toBeNull();
});

test("App derives rail proxy status label and title from stopping and restarting precedence", () => {
  const appSource = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  expect(appSource).toContain("const railProxyStatusText = stopping");
  expect(appSource).toContain('t("dash.stopping")');
  expect(appSource).toContain('t("dash.codexRestarting")');
  expect(appSource).toContain("proxyLabel={`${t(\"dash.actions\")} (${railProxyStatusText})`}");
  expect(appSource).toContain("proxyTitle={railProxyTitle}");
});
