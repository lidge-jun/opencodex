import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { PAGE_TKEY, type Page } from "../src/app-routing";
import { en } from "../src/i18n/en";
import type { TFn, TKey } from "../src/i18n/translation-context";
import { SidebarNav } from "../src/components/sidebar-nav";
import {
  isEditableTarget,
  numberModifierHeld,
  searchShortcutLabel,
  settingsShortcutLabel,
  shortcutLabel,
  shortcutStyle,
} from "../src/lib/nav-shortcuts";
import { installDom, type DomHarness } from "./helpers/dom-harness";

let dom: DomHarness | null = null;

afterEach(async () => {
  if (dom) {
    await dom.teardown();
    dom = null;
  }
});

const enT: TFn = (key: TKey) => en[key];

describe("nav-shortcuts helpers", () => {
  test("selects platform-appropriate shortcut styles and labels", () => {
    const macUa = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)";
    const linuxUa = "Mozilla/5.0 (X11; Linux x86_64)";

    expect(shortcutStyle(true, macUa)).toBe("desktop-mac");
    expect(shortcutStyle(true, linuxUa)).toBe("desktop");
    expect(shortcutStyle(false, macUa)).toBe("browser-mac");
    expect(shortcutStyle(false, linuxUa)).toBe("browser");

    expect(shortcutLabel("desktop-mac", "1")).toBe("⌘1");
    expect(shortcutLabel("desktop", "1")).toBe("Ctrl+1");
    expect(shortcutLabel("browser-mac", "1")).toBe("⌥1");
    expect(shortcutLabel("browser", "1")).toBe("Alt+1");

    expect(searchShortcutLabel("desktop-mac")).toBe("⌘K");
    expect(searchShortcutLabel("browser-mac")).toBe("⌘K");
    expect(searchShortcutLabel("desktop")).toBe("Ctrl+K");
    expect(searchShortcutLabel("browser")).toBe("Ctrl+K");

    expect(settingsShortcutLabel("desktop-mac")).toBe("⌘,");
    expect(settingsShortcutLabel("desktop")).toBe("Ctrl+,");
  });

  test("checks number modifier chords and editable targets accurately", () => {
    dom = installDom({ lang: "en", createHost: true, windowGlobals: ["HTMLElement", "Node", "Element", "requestAnimationFrame", "cancelAnimationFrame"] });
    const makeKey = (init: KeyboardEventInit) => new dom!.window.KeyboardEvent("keydown", init);

    expect(numberModifierHeld("desktop-mac", makeKey({ metaKey: true }))).toBe(true);
    expect(numberModifierHeld("desktop-mac", makeKey({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(numberModifierHeld("desktop", makeKey({ ctrlKey: true }))).toBe(true);
    expect(numberModifierHeld("browser", makeKey({ altKey: true }))).toBe(true);
    expect(numberModifierHeld("browser", makeKey({ ctrlKey: true }))).toBe(false);

    const input = dom.window.document.createElement("input");
    const button = dom.window.document.createElement("button");
    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("SidebarNav 3-axis keyboard shortcuts", () => {
  test("maps Digit1..Digit9 to the nine primary 3-axis rows and Cmd/Ctrl+, to All settings in desktop shell", async () => {
    const navigated: Page[] = [];
    dom = installDom({ lang: "en", createHost: true, windowGlobals: ["HTMLElement", "Node", "Element", "requestAnimationFrame", "cancelAnimationFrame"] });
    Object.defineProperty(dom.window.navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (X11; Linux x86_64)",
    });

    await dom.mount(
      <SidebarNav
        activeGroupId="home"
        pageLabel={page => enT(PAGE_TKEY[page])}
        pageAvailable={() => true}
        onNavigate={page => { navigated.push(page); }}
        onReveal={() => {}}
        desktopShell={true}
        t={enT}
      />,
    );

    for (let digit = 1; digit <= 9; digit++) {
      await act(async () => {
        dom!.window.dispatchEvent(new dom!.window.KeyboardEvent("keydown", {
          code: `Digit${digit}`,
          key: String(digit),
          ctrlKey: true,
          bubbles: true,
        }));
      });
    }
    expect(navigated).toEqual([
      "home",
      "providers",
      "codex-set",
      "models",
      "subagents",
      "advisor",
      "integrations",
      "usage",
      "remote",
    ]);

    await act(async () => {
      dom!.window.dispatchEvent(new dom!.window.KeyboardEvent("keydown", {
        key: ",",
        ctrlKey: true,
        bubbles: true,
      }));
    });
    expect(navigated.at(-1)).toBe("advanced");
  });

  test("ignores browser digit shortcuts and '/' while focus is inside an editable field", async () => {
    const navigated: Page[] = [];
    let revealed = 0;
    dom = installDom({ lang: "en", createHost: true, windowGlobals: ["HTMLElement", "Node", "Element", "requestAnimationFrame", "cancelAnimationFrame"] });
    Object.defineProperty(dom.window.navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (X11; Linux x86_64)",
    });

    const { container } = await dom.mount(
      <div>
        <input id="editor" type="text" />
        <SidebarNav
          activeGroupId="home"
          pageLabel={page => enT(PAGE_TKEY[page])}
          pageAvailable={() => true}
          onNavigate={page => { navigated.push(page); }}
          onReveal={() => { revealed += 1; }}
          desktopShell={false}
          t={enT}
        />
      </div>,
    );

    const input = container.querySelector<HTMLInputElement>("#editor")!;
    await act(async () => {
      input.dispatchEvent(new dom!.window.KeyboardEvent("keydown", { code: "Digit2", key: "2", altKey: true, bubbles: true }));
      input.dispatchEvent(new dom!.window.KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(navigated).toEqual([]);
    expect(revealed).toBe(0);

    await act(async () => {
      dom!.window.dispatchEvent(new dom!.window.KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(revealed).toBe(1);
    expect(container.querySelector(".nav-search-input")).not.toBeNull();
  });
});
