import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import {
  CLAUDE_ACCOUNT_REDIRECT,
  PAGE_TKEY,
  VALID_PAGES,
  hashBelongsToPage,
  readPageFromHash,
  resolveAppHashChange,
  type Page,
} from "../src/app-routing";
import { en } from "../src/i18n/en";
import { ko } from "../src/i18n/ko";
import { tr } from "../src/i18n/tr";
import type { TFn, TKey } from "../src/i18n/translation-context";
import { SidebarNav } from "../src/components/sidebar-nav";
import {
  buildSidebarSearchEntries,
  filterSidebarSearchEntries,
  normalizeSearchQuery,
} from "../src/components/sidebar-nav-search";
import { installDom, type DomHarness } from "./helpers/dom-harness";

let dom: DomHarness | null = null;

afterEach(async () => {
  if (dom) {
    await dom.teardown();
    dom = null;
  }
});

const enT: TFn = (key: TKey) => en[key];
const koT: TFn = (key: TKey) => ko[key];
const trT: TFn = (key: TKey) => tr[key];

describe("sidebar command search and legacy aliases (Trap T9)", () => {
  test("ranks legacy 'Route' and localized legacy route terms directly to Clients & Sync first", () => {
    const entries = buildSidebarSearchEntries({
      pageLabel: page => enT(PAGE_TKEY[page]),
      pageAvailable: () => true,
      t: enT,
    });
    for (const query of ["Route", "route", "라우트", "路由", "Routage", "Connect", "Integrations"]) {
      const matches = filterSidebarSearchEntries(entries, query);
      expect(matches.length).toBeGreaterThan(0);
      expect(matches[0]?.page).toBe("integrations");
    }

    const koEntries = buildSidebarSearchEntries({
      pageLabel: page => koT(PAGE_TKEY[page]),
      pageAvailable: () => true,
      t: koT,
    });
    const koRouteMatches = filterSidebarSearchEntries(koEntries, "라우트");
    expect(koRouteMatches[0]?.page).toBe("integrations");
    expect(koRouteMatches[0]?.label).toBe("클라이언트 및 동기화");

    const trEntries = buildSidebarSearchEntries({
      pageLabel: page => trT(PAGE_TKEY[page]),
      pageAvailable: () => true,
      t: trT,
    });
    expect(filterSidebarSearchEntries(trEntries, "İstemciler")[0]?.page).toBe("integrations");
    expect(filterSidebarSearchEntries(trEntries, "istemciler")[0]?.page).toBe("integrations");
    expect(filterSidebarSearchEntries(trEntries, "İstemciler ve kullanım").map(entry => entry.page)).toEqual(
      expect.arrayContaining(["integrations", "setup", "claude", "usage", "logs", "sessions", "storage", "remote", "remote-workspace"]),
    );
  });

  test("resolves legacy tier labels, legacy route hashes, and axis names to their exact targets", () => {
    const entries = buildSidebarSearchEntries({
      pageLabel: page => enT(PAGE_TKEY[page]),
      pageAvailable: () => true,
      t: enT,
    });

    const fineTuningPages = filterSidebarSearchEntries(entries, "Fine-tuning").map(entry => entry.page);
    expect(fineTuningPages).toEqual(expect.arrayContaining(["advisor", "engine", "dashboard", "advanced"]));

    const koFineTuningPages = filterSidebarSearchEntries(entries, "세부 설정").map(entry => entry.page);
    expect(koFineTuningPages).toEqual(expect.arrayContaining(["advisor", "engine", "dashboard", "advanced"]));

    const everydayPages = filterSidebarSearchEntries(entries, "Everyday").map(entry => entry.page);
    expect(everydayPages).toEqual(expect.arrayContaining(["home", "providers", "codex-set", "models", "subagents", "integrations", "usage", "remote"]));

    expect(filterSidebarSearchEntries(entries, "Core").map(entry => entry.page)).toContain("providers");
    expect(filterSidebarSearchEntries(entries, "Providers & Accounts").map(entry => entry.page)).toEqual(["providers", "codex-set"]);
    expect(filterSidebarSearchEntries(entries, "Routes & Models").map(entry => entry.page)).toEqual(["models", "subagents", "advisor"]);
    expect(filterSidebarSearchEntries(entries, "System & Settings").map(entry => entry.page)).toEqual(["engine", "dashboard", "startup", "advanced"]);

    expect(filterSidebarSearchEntries(entries, "#combos")[0]?.page).toBe("models");
    expect(filterSidebarSearchEntries(entries, "#routing")[0]?.page).toBe("models");
    expect(filterSidebarSearchEntries(entries, "#lab")[0]?.page).toBe("models");
    expect(filterSidebarSearchEntries(entries, "#debug")[0]?.page).toBe("logs");
    expect(filterSidebarSearchEntries(entries, "#codex-auth")[0]?.page).toBe("codex-set");
    expect(filterSidebarSearchEntries(entries, "#api")[0]?.page).toBe("integrations");
    expect(filterSidebarSearchEntries(entries, "#grok")[0]?.page).toBe("integrations");
    expect(filterSidebarSearchEntries(entries, "İnce ayar").map(entry => entry.page)).toEqual(
      expect.arrayContaining(["advisor", "engine", "dashboard", "advanced"]),
    );
    expect(filterSidebarSearchEntries(entries, "#integrations/claude/desktop")[0]?.page).toBe("claude");
    expect(filterSidebarSearchEntries(entries, "#engine")[0]?.page).toBe("engine");
    expect(normalizeSearchQuery("  ##Combos ")).toBe("combos");
  });

  test("omits unavailable pages such as Remote Workspace when no hub workspace is active", () => {
    const entries = buildSidebarSearchEntries({
      pageLabel: page => enT(PAGE_TKEY[page]),
      pageAvailable: page => page !== "remote-workspace",
      t: enT,
    });
    expect(entries.some(entry => entry.page === "remote-workspace")).toBe(false);
    expect(filterSidebarSearchEntries(entries, "Remote Workspace")).toEqual([]);
  });

  test("renders all 3-axis sections without a folding tier and navigates via Cmd+K search", async () => {
    const navigated: Page[] = [];
    let revealed = 0;
    dom = installDom({ lang: "en", createHost: true, windowGlobals: ["HTMLElement", "Node", "Element", "requestAnimationFrame", "cancelAnimationFrame"] });
    const { container } = await dom.mount(
      <aside className="sidebar">
        <nav>
          <SidebarNav
            activeGroupId="home"
            pageLabel={page => enT(PAGE_TKEY[page])}
            pageAvailable={() => true}
            onNavigate={page => { navigated.push(page); }}
            onReveal={() => { revealed += 1; }}
            desktopShell={false}
            t={enT}
          />
        </nav>
      </aside>,
    );

    const sections = Array.from(container.querySelectorAll<HTMLElement>(".nav-section"));
    expect(sections.map(el => el.dataset.section)).toEqual([
      "pinned",
      "providers-accounts",
      "routes-models",
      "clients-usage",
      "system",
    ]);
    expect(container.querySelectorAll(".nav-item").length).toBe(12);
    expect(container.textContent).toContain("Providers & Accounts");
    expect(container.textContent).toContain("Routes & Models");
    expect(container.textContent).toContain("Clients & Usage");
    expect(container.textContent).toContain("System & Settings");
    expect(container.textContent).toContain("Clients & Sync");
    expect(container.textContent).toContain("Engine & runtime");
    expect(container.textContent).not.toContain("Fine-tuning");
    expect(container.textContent).not.toContain("Everyday");

    const openBtn = container.querySelector<HTMLButtonElement>(".nav-search-open");
    expect(openBtn).not.toBeNull();
    await act(async () => { openBtn!.click(); });
    expect(revealed).toBe(1);

    const input = container.querySelector<HTMLInputElement>(".nav-search-input");
    expect(input).not.toBeNull();
    const setNativeValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setNativeValue.call(input!, "Route");
      input!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });

    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(options.length).toBeGreaterThan(0);
    expect(options[0]?.textContent).toContain("Clients & Sync");

    await act(async () => {
      input!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      input!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      input!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(navigated).toEqual(["integrations"]);
    expect(container.querySelector(".nav-search-input")).toBeNull();

    const reopenedBtn = container.querySelector<HTMLButtonElement>(".nav-search-open")!;
    await act(async () => { reopenedBtn.click(); });
    const searchInput2 = container.querySelector<HTMLInputElement>(".nav-search-input")!;
    await act(async () => {
      searchInput2.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".nav-search-input")).toBeNull();
  });
});

describe("route hash preservation across 3-axis sidebar reorganization (Trap T2 / T9)", () => {
  test("preserves every canonical route hash and every legacy hash redirect unchanged", () => {
    for (const page of VALID_PAGES) {
      expect(readPageFromHash(`#${page}`)).toBe(page);
      expect(hashBelongsToPage(page, page)).toBe(true);
      expect(resolveAppHashChange(page)).toEqual({ page, replaceTo: null });
    }

    const legacyRedirects: readonly [string, Page, string][] = [
      ["debug", "logs", "logs/debug"],
      ["codex-auth", "codex-set", "codex-set"],
      ["combos", "models", "models/combos"],
      ["routing", "models", "models/routing"],
      ["lab", "models", "models/compatibility"],
      ["api", "integrations", "integrations/keys"],
      ["grok", "integrations", "integrations/grok"],
      ["integrations/claude", "claude", "claude/code"],
      ["integrations/claude/desktop", "claude", "claude/desktop"],
      ["claude/account", "providers", CLAUDE_ACCOUNT_REDIRECT],
      ["claude/settings", "claude", "claude/code"],
      ["providers/workspace", "providers", "providers"],
    ];
    for (const [hash, page, replaceTo] of legacyRedirects) {
      expect(resolveAppHashChange(hash)).toEqual({ page, replaceTo });
    }
  });
});
