import { afterEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ThemeSwitch, type ThemeMode } from "../src/components/theme-switch";
import { en } from "../src/i18n/en";
import { ko } from "../src/i18n/ko";
import { loadLocaleCatalog } from "../src/i18n/loader";
import { LanguageProvider } from "../src/i18n/provider";
import { getActiveLocale, setActiveLocale, type Locale } from "../src/i18n/shared";

const modes: ThemeMode[] = ["light", "dark", "system"];
let dom: DomHarness | null = null;
let previousLocale: Locale;
let root: Root | null = null;

function mount(theme: ThemeMode, onChange: (mode: ThemeMode) => void, locale: "en" | "ko" = "en") {
  previousLocale = getActiveLocale();
  dom?.restore();
  dom = installDom({ url: "http://127.0.0.1:10100/", lang: locale, createHost: true });
  const host = dom.host;
  root = dom.trackRoot(createRoot(host));
  const render = (mode: ThemeMode) => act(() => {
    root!.render(<LanguageProvider><ThemeSwitch theme={mode} onChange={onChange} /></LanguageProvider>);
  });
  render(theme);
  return { host, render };
}

afterEach(async () => {
  try {
    await dom?.teardown(root);
  } finally {
    root = null;
    dom = null;
    setActiveLocale(previousLocale);
  }
});

for (const [locale, dict] of [["en", en], ["ko", ko]] as const) {
  test(`the theme button names the current and next mode in ${locale}, with a decorative icon`, async () => {
    await loadLocaleCatalog(locale);
    const { host } = mount("system", () => {}, locale);
    // Design system v2: one button in the sidebar foot's orb row; a click steps to the next mode.
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons).toHaveLength(1);
    const button = buttons[0]!;
    expect(button.type).toBe("button");
    const label = dict["shellV2.themeCycle"]
      .replace("{mode}", dict["theme.system"])
      .replace("{next}", dict["theme.light"]);
    expect(button.getAttribute("aria-label")).toBe(label);
    expect(button.title).toBe(label);
    expect(button.textContent?.trim()).toBe("");
    expect(button.querySelectorAll("svg")).toHaveLength(1);
    expect(button.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });
}

test("the button shows whichever mode is controlled, including after re-render", () => {
  const { host, render } = mount("light", () => {});
  for (const mode of modes) {
    render(mode);
    const button = host.querySelector("button")!;
    expect(button.getAttribute("data-mode")).toBe(mode);
    expect(button.getAttribute("aria-label")).toContain(en[`theme.${mode}`]);
  }
});

test("a click steps light, dark, system and back to light", () => {
  const calls: ThemeMode[] = [];
  const { host, render } = mount("light", mode => calls.push(mode));
  for (const mode of modes) {
    render(mode);
    act(() => { host.querySelector("button")!.click(); });
  }
  expect(calls).toEqual(["dark", "system", "light"]);
});
