import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { installDom, type DomHarnessWithHost } from "../helpers/dom-harness";
import { I18nContext, interpolate, type TKey, type Vars } from "../../src/i18n/translation-context";
import { EN_CATALOG } from "../../src/i18n/loader";
import { Notice, Select, Switch, ToastNotice } from "../../src/ui";
import { Button } from "../../src/components/ui-v2/button";
import { ProxyLever } from "../../src/components/ui-v2/proxy-lever";
import { SegmentedControl } from "../../src/components/ui-v2/segmented-control";
import { SectionSwitcher } from "../../src/components/SectionSwitcher";
import { SectionTabs } from "../../src/components/section-tabs";
import { ColumnsMenu } from "../../src/components/v2-logs/columns-menu";
import { OpenBrowserPrefToggle } from "../../src/components/open-browser-pref-toggle";
import { StatusPill } from "../../src/components/shared/StatusPill";
import { RetryNotice } from "../../src/components/shared/FeedbackBanner";
import ClientConfigDialog from "../../src/components/apikeys-workspace/ClientConfigDialog";
import ProviderModelsNotice from "../../src/components/ProviderModelsNotice";
import { IconX } from "../../src/icons";

function TestI18nProvider({ children }: { children: ReactNode }) {
  const t = (key: TKey, vars?: Vars) => interpolate(EN_CATALOG[key], vars);
  return (
    <I18nContext.Provider value={{ locale: "en", setLocale: () => {}, t }}>
      {children}
    </I18nContext.Provider>
  );
}

const INTERACTIVE_SELECTOR = [
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "[role='button']",
  "[role='switch']",
  "[role='combobox']",
  "[role='radio']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
].join(", ");

function accessibleNameOf(el: Element, doc: Document): string {
  const ariaLabel = el.getAttribute("aria-label")?.trim();
  if (ariaLabel) return ariaLabel;
  const labelledBy = el.getAttribute("aria-labelledby")?.trim();
  if (labelledBy) {
    const resolved = labelledBy
      .split(/\s+/)
      .map(id => doc.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
    if (resolved) return resolved;
  }
  const id = el.getAttribute("id");
  if (id) {
    const externalLabel = doc.querySelector(`label[for="${id}"]`)?.textContent?.trim();
    if (externalLabel) return externalLabel;
  }
  const wrappingLabel = el.closest("label")?.textContent?.trim();
  if (wrappingLabel) return wrappingLabel;
  const text = el.textContent?.trim();
  if (text) return text;
  const alt = el.querySelector("img[alt]")?.getAttribute("alt")?.trim();
  if (alt) return alt;
  return "";
}

function unlabeledControlsIn(root: ParentNode, doc: Document): string[] {
  const missing: string[] = [];
  for (const el of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if (el.getAttribute("aria-hidden") === "true") continue;
    if (accessibleNameOf(el, doc).length === 0) {
      missing.push(el.outerHTML.slice(0, 120));
    }
  }
  return missing;
}

describe("WCAG 2.2 AA interactive labeling and non-color-only status", () => {
  let dom: DomHarnessWithHost;

  beforeEach(() => {
    dom = installDom({
      createHost: true,
      navigatorLanguage: "en-US",
      windowGlobals: ["HTMLElement", "HTMLButtonElement", "HTMLDialogElement", "KeyboardEvent", "MouseEvent", "Event"],
    });
  });

  afterEach(async () => {
    await dom.teardown();
  });

  test("shared interactive controls and icon buttons all expose accessible names", async () => {
    const { container } = await dom.mount(
      <TestI18nProvider>
        <div>
          <Switch on={true} onClick={() => {}} label="Auto switch" />
          <Switch on={false} onClick={() => {}} label="Visible label switch" showLabel />
          <Switch on={true} mixed={true} onClick={() => {}} label="Bulk selection" />
          <Select
            value="a"
            label="Routing mode"
            options={[
              { value: "a", label: "Auto" },
              { value: "b", label: "Manual" },
            ]}
            onChange={() => {}}
          />
          <Button variant="primary">Save settings</Button>
          <Button variant="ghost" size="icon" aria-label="Close panel">
            <IconX aria-hidden="true" />
          </Button>
          <ProxyLever
            restartLabel="Reload Codex models"
            stopLabel="Stop Proxy"
            hint="Pull halfway to reload, all the way down to stop"
            restarting={false}
            stopping={false}
            onRestart={() => {}}
            onStop={() => {}}
          />
          <SegmentedControl
            aria-label="Time window"
            value="day"
            onChange={() => {}}
            items={[
              { value: "day", label: "24h" },
              { value: "week", label: "7d" },
            ]}
          />
          <SectionSwitcher
            ariaLabel="Settings sections"
            currentPage="providers"
            onNavigate={() => {}}
            items={[
              { page: "providers", label: "Providers" },
              { page: "models", label: "Models" },
            ]}
          />
          <SectionTabs
            scope="a11y"
            ariaLabel="Page sections"
            items={[
              { id: "general", label: "General" },
              { id: "quota", label: "Quota" },
            ]}
          />
          <ColumnsMenu
            options={[{ key: "model", label: "Model" }, { key: "status", label: "Status" }]}
            visible={{ model: true, status: false }}
            onToggle={() => {}}
            label="Columns"
            menuLabel="Toggle table columns"
          />
          <OpenBrowserPrefToggle />
          <StatusPill tone="ok" onActivate={() => {}}>Connected</StatusPill>
        </div>
      </TestI18nProvider>,
    );

    expect(unlabeledControlsIn(container, dom.document)).toEqual([]);

    const switchInput = container.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(switchInput).not.toBeNull();
    expect(switchInput?.getAttribute("aria-checked")).toBe("false");

    const lever = container.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="ArrowDown End"]');
    expect(lever).not.toBeNull();
    const describedId = lever?.getAttribute("aria-describedby");
    expect(describedId).toBeTruthy();
    expect(dom.document.getElementById(describedId!)?.textContent).toContain("Pull halfway to reload");
  });

  test("status notices and pills never rely on color alone", async () => {
    const { container } = await dom.mount(
      <TestI18nProvider>
        <div>
          <Notice tone="ok">Settings saved</Notice>
          <Notice tone="warn">Degraded quota refresh</Notice>
          <Notice tone="err" role="alert">Request failed</Notice>
          <StatusPill tone="ok">Healthy</StatusPill>
          <StatusPill tone="warn">Cooling down</StatusPill>
          <StatusPill tone="err">Offline</StatusPill>
          <StatusPill tone="info">Syncing</StatusPill>
          <RetryNotice message="Quota fetch timed out" onRetry={() => {}} />
        </div>
      </TestI18nProvider>,
    );

    const statusNodes = [...container.querySelectorAll('[role="status"], [role="alert"]')];
    expect(statusNodes.length).toBe(4);
    for (const node of statusNodes) {
      expect(node.textContent?.trim().length).toBeGreaterThan(0);
      expect(node.querySelector("svg")).not.toBeNull();
    }

    const pillTexts = [...container.querySelectorAll("span")]
      .map(node => node.textContent?.trim())
      .filter(text => text === "Healthy" || text === "Cooling down" || text === "Offline" || text === "Syncing");
    expect(pillTexts).toEqual(["Healthy", "Cooling down", "Offline", "Syncing"]);
  });

  test("live regions emit a single announcement per update for toast, copy, and provider status", async () => {
    const { root } = await dom.mount(
      <TestI18nProvider>
        <ToastNotice tone="ok" dismissLabel="Close" onDismiss={() => {}}>
          Saved quota threshold
        </ToastNotice>
      </TestI18nProvider>,
    );

    const toastRegions = dom.document.body.querySelectorAll('[role="status"][aria-live="polite"]');
    expect(toastRegions.length).toBe(1);
    expect(toastRegions[0]?.textContent).toContain("Saved quota threshold");
    expect(unlabeledControlsIn(dom.document.body, dom.document)).toEqual([]);

    await act(async () => {
      root.render(
        <TestI18nProvider>
          <ToastNotice tone="err" dismissLabel="Close" onDismiss={() => {}}>
            Quota update failed
          </ToastNotice>
        </TestI18nProvider>,
      );
    });
    const updatedRegions = dom.document.body.querySelectorAll('[role="status"][aria-live="polite"]');
    expect(updatedRegions.length).toBe(1);
    expect(updatedRegions[0]?.textContent).toContain("Quota update failed");

    await act(async () => {
      root.render(
        <TestI18nProvider>
          <ClientConfigDialog
            client="claude-code"
            envelope={{
              modelCount: 2,
              modelsWithoutLimits: 0,
              apiKeyEnv: "OPENCODEX_API_KEY",
              destination: "~/.claude/settings.json",
              exportHint: "export OPENCODEX_API_KEY=ocx_...",
            }}
            json='{"model":"gpt-5"}'
            hasKeys={true}
            announcement="Copied configuration"
            onClose={() => {}}
            onCopy={() => {}}
            onDownload={() => {}}
          />
        </TestI18nProvider>,
      );
    });
    const configLiveRegions = dom.document.querySelectorAll('[aria-live="polite"][aria-atomic="true"]');
    expect(configLiveRegions.length).toBe(1);
    expect(configLiveRegions[0]?.textContent).toBe("Copied configuration");
    expect(unlabeledControlsIn(dom.document.body, dom.document)).toEqual([]);

    await act(async () => {
      root.render(
        <TestI18nProvider>
          <ProviderModelsNotice
            provider="openai"
            loading={false}
            failed={false}
            providerKnown={true}
            initialRegistration={false}
            onClose={() => {}}
            onOpenModels={() => {}}
          />
        </TestI18nProvider>,
      );
    });
    const noticeRegions = dom.document.querySelectorAll('[role="status"][aria-live="polite"]');
    expect(noticeRegions.length).toBe(1);
    expect(noticeRegions[0]?.textContent?.trim().length).toBeGreaterThan(0);
  });
});
