import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useRef, useState, type ReactNode } from "react";
import { installDom, type DomHarnessWithHost } from "../helpers/dom-harness";
import { I18nContext, interpolate, type TKey, type Vars } from "../../src/i18n/translation-context";
import { EN_CATALOG } from "../../src/i18n/loader";
import { confirmAction, requestTextValue } from "../../src/action-dialogs";
import { useManagedDialog } from "../../src/components/shared/use-managed-dialog";
import ProviderModelsNotice from "../../src/components/ProviderModelsNotice";
import { RemoveConfirmDialog, UnsavedLeaveDialog } from "../../src/components/provider-workspace/ProviderDialogs";
import { ModelsContextSettingsModal } from "../../src/components/models-page/ModelsContextSettingsModal";
import { Select } from "../../src/ui";
import { SegmentedControl } from "../../src/components/ui-v2/segmented-control";
import { SectionTabs } from "../../src/components/section-tabs";
import { ColumnsMenu } from "../../src/components/v2-logs/columns-menu";
import { ProxyLever } from "../../src/components/ui-v2/proxy-lever";

function TestI18nProvider({ children }: { children: ReactNode }) {
  const t = (key: TKey, vars?: Vars) => interpolate(EN_CATALOG[key], vars);
  return (
    <I18nContext.Provider value={{ locale: "en", setLocale: () => {}, t }}>
      {children}
    </I18nContext.Provider>
  );
}

function ManagedDialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" id="open-managed" onClick={() => setOpen(true)}>Open managed</button>
      {open && <ManagedDialogBody onClose={() => setOpen(false)} />}
    </div>
  );
}

function ManagedDialogBody({ onClose }: { onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useManagedDialog(dialogRef, closeRef);
  return (
    <dialog ref={dialogRef} aria-label="Managed dialog" onCancel={e => { e.preventDefault(); onClose(); }}>
      <button ref={closeRef} type="button" id="close-managed" onClick={onClose}>Close</button>
    </dialog>
  );
}

const settled = () => new Promise<void>(resolve => { queueMicrotask(resolve); });

describe("WCAG 2.2 AA dialogs, focus restoration, and destructive-button safety", () => {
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

  test("destructive confirmAction never autofocuses the destructive button and restores focus on close", async () => {
    const trigger = dom.document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Delete provider";
    dom.host.append(trigger);
    trigger.focus();

    const answer = confirmAction({
      message: "Delete this provider permanently?",
      confirmLabel: "Delete",
      tone: "danger",
    });
    await settled();

    const dialog = dom.document.querySelector("dialog");
    expect(dialog).not.toBeNull();
    const destructiveButton = dialog?.querySelector<HTMLButtonElement>("button.btn-danger");
    expect(destructiveButton).not.toBeNull();
    expect(destructiveButton?.hasAttribute("autofocus")).toBe(false);
    expect(dom.document.activeElement).not.toBe(destructiveButton);
    expect(dom.document.activeElement?.textContent).toBe("Cancel");

    dialog?.dispatchEvent(new dom.window.Event("cancel", { cancelable: true }) as unknown as Event);
    expect(await answer).toBe(false);
    expect(dom.document.activeElement).toBe(trigger);
  });

  test("requestTextValue links validation errors via aria-invalid and aria-describedby and restores focus", async () => {
    const trigger = dom.document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Rename";
    dom.host.append(trigger);
    trigger.focus();

    const pending = requestTextValue({
      message: "Alias",
      validate: value => (value.trim() ? null : "Alias is required"),
    });
    await settled();

    const dialog = dom.document.querySelector("dialog")!;
    const input = dialog.querySelector("input") as HTMLInputElement;
    expect(dom.document.activeElement).toBe(input);

    const form = dialog.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new dom.window.Event("submit", { cancelable: true, bubbles: true }) as unknown as Event);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const errId = input.getAttribute("aria-describedby");
    expect(errId).toBeTruthy();
    expect(dom.document.getElementById(errId!)?.getAttribute("role")).toBe("alert");

    (dialog.querySelector(".modal-backdrop-dismiss") as HTMLButtonElement).click();
    expect(await pending).toBeNull();
    expect(dom.document.activeElement).toBe(trigger);
  });

  test("ProviderModelsNotice traps Tab/Shift+Tab, dismisses on Escape, and restores trigger focus", async () => {
    let closed = 0;
    const trigger = dom.document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Open notice";
    dom.host.append(trigger);
    trigger.focus();

    const dialogHost = dom.document.createElement("div");
    dom.document.body.append(dialogHost);
    const { root } = await dom.mount(
      <TestI18nProvider>
        <ProviderModelsNotice
          provider="openai"
          loading={false}
          failed={false}
          providerKnown={true}
          initialRegistration={false}
          onClose={() => { closed += 1; }}
          onOpenModels={() => {}}
        />
      </TestI18nProvider>,
      dialogHost,
    );

    const overlay = dom.document.querySelector<HTMLElement>('[role="dialog"]')!;
    const buttons = [...overlay.querySelectorAll<HTMLButtonElement>("button:not([disabled])")];
    expect(buttons.length).toBe(2);
    expect(dom.document.activeElement).toBe(buttons[1]);

    overlay.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }) as unknown as Event);
    expect(dom.document.activeElement).toBe(buttons[0]);

    overlay.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    expect(dom.document.activeElement).toBe(buttons[1]);

    overlay.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    expect(closed).toBe(1);

    await act(async () => { root.unmount(); });
    expect(dom.document.activeElement).toBe(trigger);
  });

  test("RemoveConfirmDialog and UnsavedLeaveDialog never autofocus destructive buttons and dismiss via backdrop/Escape", async () => {
    let cancelled = 0;
    const { root } = await dom.mount(
      <TestI18nProvider>
        <RemoveConfirmDialog
          providerName="demo"
          defaultProviderName={null}
          onConfirm={() => {}}
          onCancel={() => { cancelled += 1; }}
        />
      </TestI18nProvider>,
    );

    const dangerBtn = dom.document.querySelector<HTMLButtonElement>("button.btn-danger");
    expect(dangerBtn).not.toBeNull();
    expect(dangerBtn?.hasAttribute("autofocus")).toBe(false);
    expect(dom.document.activeElement).not.toBe(dangerBtn);

    const backdrop = dom.document.querySelector<HTMLButtonElement>(".modal-backdrop-dismiss");
    expect(backdrop?.getAttribute("aria-label")).toBe("Close");
    await act(async () => { backdrop?.click(); });
    expect(cancelled).toBe(1);

    await act(async () => {
      root.render(
        <TestI18nProvider>
          <UnsavedLeaveDialog onSave={() => {}} onDiscard={() => {}} onCancel={() => { cancelled += 1; }} saving={true} />
        </TestI18nProvider>,
      );
    });
    const discardBtn = dom.document.querySelector<HTMLButtonElement>("button.btn-danger");
    expect(discardBtn?.hasAttribute("autofocus")).toBe(false);
    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true }) as unknown as Event);
    expect(cancelled).toBe(1);
  });

  test("useManagedDialog focuses initial target on open and restores trigger focus on close", async () => {
    const { container } = await dom.mount(<ManagedDialogHarness />);
    const opener = container.querySelector<HTMLButtonElement>("#open-managed")!;
    opener.focus();

    await act(async () => { opener.click(); });
    const closer = container.querySelector<HTMLButtonElement>("#close-managed")!;
    expect(dom.document.activeElement).toBe(closer);

    await act(async () => { closer.click(); });
    expect(dom.document.activeElement).toBe(opener);
  });

  test("Escape inside ModelsContextSettingsModal closes an open Select or stacked dialog without dismissing the modal", async () => {
    const t = (key: TKey, vars?: Vars) => interpolate(EN_CATALOG[key], vars);
    let closed = 0;

    function ModalWithSelect() {
      const [choice, setChoice] = useState("a");
      return (
        <TestI18nProvider>
          <ModelsContextSettingsModal
            provider="openai"
            saving={false}
            error=""
            t={t}
            onClose={() => { closed += 1; }}
            onSave={() => {}}
          >
            <Select
              value={choice}
              label="Target model"
              options={[
                { value: "a", label: "Model A" },
                { value: "b", label: "Model B" },
              ]}
              onChange={setChoice}
            />
          </ModelsContextSettingsModal>
        </TestI18nProvider>
      );
    }

    const { container } = await dom.mount(<ModalWithSelect />);
    const selectTrigger = container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    selectTrigger.focus();

    await act(async () => {
      selectTrigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(selectTrigger.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      selectTrigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(selectTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(closed).toBe(0);

    await act(async () => {
      dom.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(closed).toBe(0);

    const stacked = confirmAction({ message: "Discard draft?" });
    await settled();
    await act(async () => {
      dom.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(closed).toBe(0);
    dom.document.querySelector("dialog")?.dispatchEvent(new dom.window.Event("cancel", { cancelable: true }) as unknown as Event);
    expect(await stacked).toBe(false);

    await act(async () => {
      dom.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(closed).toBe(1);
  });
});

describe("WCAG 2.2 AA keyboard-only operability for shared controls", () => {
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

  test("Select supports ArrowDown, End, skipping disabled options, Enter commit, and Escape cancel", async () => {
    function SelectHarness() {
      const [val, setVal] = useState("first");
      return (
        <div>
          <Select
            value={val}
            label="Model tier"
            options={[
              { value: "first", label: "First" },
              { value: "disabled", label: "Disabled", disabled: true },
              { value: "third", label: "Third" },
            ]}
            onChange={setVal}
          />
          <output data-testid="selected">{val}</output>
        </div>
      );
    }

    const { container } = await dom.mount(<SelectHarness />);
    const trigger = container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    trigger.focus();

    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event);
    });
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(container.querySelector("output")?.textContent).toBe("third");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(dom.document.activeElement).toBe(trigger);

    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }) as unknown as Event);
    });
    await act(async () => {
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(container.querySelector("output")?.textContent).toBe("third");
    expect(dom.document.activeElement).toBe(trigger);
  });

  test("SegmentedControl and SectionTabs support roving tabindex and arrow/Home/End navigation", async () => {
    function TabsHarness() {
      const [range, setRange] = useState<"24h" | "7d" | "30d">("24h");
      return (
        <div>
          <SegmentedControl
            aria-label="Range"
            value={range}
            onChange={setRange}
            items={[
              { value: "24h", label: "24h" },
              { value: "7d", label: "7d" },
              { value: "30d", label: "30d" },
            ]}
          />
          <SectionTabs
            scope="kb"
            ariaLabel="Sections"
            items={[
              { id: "one", label: "One" },
              { id: "two", label: "Two" },
              { id: "three", label: "Three" },
            ]}
          />
        </div>
      );
    }

    const { container } = await dom.mount(<TabsHarness />);
    const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.map(r => r.tabIndex)).toEqual([0, -1, -1]);
    radios[0]!.focus();

    await act(async () => {
      radios[0]!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(radios[1]?.getAttribute("aria-checked")).toBe("true");
    expect(radios.map(r => r.tabIndex)).toEqual([-1, 0, -1]);
    expect(dom.document.activeElement).toBe(radios[1]);

    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map(t => t.tabIndex)).toEqual([0, -1, -1]);
    tabs[0]!.focus();

    await act(async () => {
      tabs[0]!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
    expect(dom.document.activeElement).toBe(tabs[2]);
  });

  test("ColumnsMenu and ProxyLever operate completely from the keyboard", async () => {
    const toggled: string[] = [];
    let reloads = 0;
    let stops = 0;

    const { container } = await dom.mount(
      <div>
        <ColumnsMenu
          options={[
            { key: "model", label: "Model" },
            { key: "latency", label: "Latency" },
          ]}
          visible={{ model: true, latency: false }}
          onToggle={key => toggled.push(key)}
          label="Columns"
          menuLabel="Table columns"
        />
        <ProxyLever
          restartLabel="Reload Codex models"
          stopLabel="Stop Proxy"
          hint="Use ArrowDown to reload or End to stop"
          restarting={false}
          stopping={false}
          onRestart={() => { reloads += 1; }}
          onStop={() => { stops += 1; }}
        />
      </div>,
    );

    const menuTrigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
    await act(async () => { menuTrigger.click(); });
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')];
    expect(dom.document.activeElement).toBe(items[0]);

    await act(async () => {
      items[0]!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(dom.document.activeElement).toBe(items[1]);
    await act(async () => { items[1]!.click(); });
    expect(toggled).toEqual(["latency"]);

    await act(async () => {
      dom.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(dom.document.activeElement).toBe(menuTrigger);

    const lever = container.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="ArrowDown End"]')!;
    await act(async () => {
      lever.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event);
      lever.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(reloads).toBe(1);
    expect(stops).toBe(1);
  });
});
