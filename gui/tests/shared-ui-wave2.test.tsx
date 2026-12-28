import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act, useRef, useState } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import type { TFn } from "../src/i18n/shared";
import { ChecklistProgressBar, ChecklistStepRow } from "../src/components/shared/ChecklistStepRow";
import { RetryNotice } from "../src/components/shared/FeedbackBanner";
import { HelpTip } from "../src/components/shared/HelpDisclosure";
import { ProviderBadge, ProviderMark } from "../src/components/shared/ProviderBadge";
import { SettingRow } from "../src/components/shared/SettingRow";
import { StatusPill } from "../src/components/shared/StatusPill";
import { buildModelSelectOptions, withStaleSelectOption } from "../src/components/shared/model-picker-options";
import { useManagedDialog } from "../src/components/shared/use-managed-dialog";
import { SidebarNav } from "../src/components/sidebar-nav";
import { StrategySeg } from "../src/components/combo-workspace-controls";
import { SuggestionExcludeProviders } from "../src/components/route-board/SuggestionExcludeProviders";
import SubagentDelegationSection from "../src/components/subagents-workspace/SubagentDelegationSection";
import SubagentSurfaceWarningModal from "../src/components/SubagentSurfaceWarningModal";
import PlaintextV2ConsentModal from "../src/components/PlaintextV2ConsentModal";
import type { UltraModePatch, UltraModeState } from "../src/pages/use-subagent-delegation";
import { COMBO_STRATEGIES, type ComboStrategy } from "../src/combo-workspace-data";

const GUI_ROOT = join(import.meta.dir, "..");
const GLOBALS = ["document", "window", "navigator", "HTMLElement", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;

let saved: Record<string, PropertyDescriptor | undefined>;
let win: Window;
let host: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  saved = Object.fromEntries(GLOBALS.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  win = new Window({ url: "http://localhost/" });
  win.localStorage.setItem("ocx-lang", "en");
  for (const key of GLOBALS) {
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
    await act(async () => { current.unmount(); });
    root = null;
  }
  win.close();
  for (const key of GLOBALS) {
    if (saved[key]) Object.defineProperty(globalThis, key, saved[key]!);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function renderNode(node: React.ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider>{node}</LanguageProvider>);
  });
}

describe("Phase 100 Wave 2 shared UI cutover", () => {
  test("deleted duplicated helper files remain absent", () => {
    const removed = [
      "src/components/v2-connect/classes.ts",
      "src/components/v2-connect/help-toggle.tsx",
      "src/components/v2-subagents/frame-classes.ts",
      "src/components/v2-subagents/use-help-disclosure.tsx",
      "src/pages/claude-code-helper-options.ts",
    ];
    for (const rel of removed) {
      expect(existsSync(join(GUI_ROOT, rel))).toBe(false);
    }
  });

  test("model-picker-options deduplicates, inserts stale values, and preserves ReactNode labels", () => {
    const base = [{ value: "a", label: "A" }, { value: "b", label: "B" }];
    expect(withStaleSelectOption(base, "a")).toHaveLength(2);
    expect(withStaleSelectOption(base, "stale", { placement: "prepend", disabled: true })[0]).toEqual({
      value: "stale",
      label: "stale",
      disabled: true,
    });
    const built = buildModelSelectOptions(["gpt-5", "gpt-5", "claude-sonnet-4-6"], {
      unsetLabel: "Default",
      current: "removed/model",
      formatLabel: model => `fmt:${model}`,
      formatStale: model => `stale:${model}`,
    });
    expect(built.map(option => option.value)).toEqual(["", "gpt-5", "claude-sonnet-4-6", "removed/model"]);
    expect(built[3]?.label).toBe("stale:removed/model");
  });

  test("StatusPill preserves legacy badge classes, data attributes, and interactive button semantics", async () => {
    let activated = 0;
    await renderNode(
      <>
        <StatusPill surface="legacy" tone="ok" dataAttrs={{ "data-gateway-state": "connected" }}>Connected</StatusPill>
        <StatusPill
          surface="legacy"
          tone="warn"
          dataState="stale"
          ariaLabel="Cursor — Update needed — Re-apply"
          onActivate={() => { activated += 1; }}
        >
          Update needed
        </StatusPill>
      </>,
    );
    const pill = host.querySelector<HTMLElement>('[data-gateway-state="connected"]')!;
    expect(pill.className).toBe("badge badge-green");
    const button = host.querySelector<HTMLButtonElement>("button.integration-badge-action")!;
    expect(button.getAttribute("data-integration-state")).toBe("stale");
    expect(button.getAttribute("aria-label")).toBe("Cursor — Update needed — Re-apply");
    await act(async () => { button.click(); });
    expect(activated).toBe(1);
  });

  test("ProviderBadge renders brand mark and formatted provider display name", async () => {
    await renderNode(<ProviderBadge provider="openai" size={16} />);
    expect(host.textContent).toContain("OpenAI");
    expect(host.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  test("ChecklistProgressBar and ChecklistStepRow expose accessible progress, step state, and focus-visible ring", async () => {
    await renderNode(
      <>
        <h2 id="chk-title">Getting started</h2>
        <ChecklistProgressBar labelledBy="chk-title" doneCount={1} total={3} pending={false} />
        <ol>
          <ChecklistStepRow
            step={{ key: "done-step", title: "Add provider", hint: "Connect one", done: true, onOpen: () => {} }}
            index={0}
            current={false}
            variant="compact"
            openLabel="Open"
            doneLabel="Done"
            todoLabel="To do"
          />
          <ChecklistStepRow
            step={{ key: "todo-step", title: "Send request", hint: "Try it", done: false, onOpen: () => {} }}
            index={1}
            current={true}
            variant="compact"
            openLabel="Open"
            doneLabel="Done"
            todoLabel="To do"
          />
        </ol>
      </>,
    );
    const bar = host.querySelector<HTMLElement>('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("1");
    expect(bar.getAttribute("aria-valuemax")).toBe("3");
    const doneBtn = host.querySelector<HTMLButtonElement>('li[data-step="done-step"] button')!;
    const todoBtn = host.querySelector<HTMLButtonElement>('li[data-step="todo-step"] button')!;
    expect(doneBtn.textContent).toContain("Done");
    expect(todoBtn.getAttribute("aria-current")).toBe("step");
    expect(todoBtn.className).toContain("focus-visible:outline-highlight");
  });

  test("⌘K SidebarNav sets aria-expanded dynamically, navigates with ArrowDown/Up without hijacking Home/End, and wires Fine-tuning aria-controls", async () => {
    await renderNode(
      <SidebarNav
        activeGroupId={null}
        pageLabel={page => page}
        pageAvailable={() => true}
        onNavigate={() => {}}
        onReveal={() => {}}
        desktopShell={false}
        t={((key: string) => key) as TFn}
      />,
    );
    const tierToggle = host.querySelector<HTMLButtonElement>(".nav-tier-toggle")!;
    const controlledId = tierToggle.getAttribute("aria-controls");
    expect(controlledId).toBeTruthy();
    expect(document.getElementById(controlledId!)).not.toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>(".nav-search-open")!.click(); });
    const input = host.querySelector<HTMLInputElement>(".nav-search-input")!;
    expect(input.getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "logs");
      input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const options = host.querySelectorAll<HTMLElement>('[role="option"]');
    expect(options.length).toBeGreaterThan(1);
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(options[0]);

    await act(async () => {
      input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(options[1]);

    let endEvent!: KeyboardEvent;
    await act(async () => {
      endEvent = new win.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
      input.dispatchEvent(endEvent);
    });
    expect(endEvent.defaultPrevented).toBe(false);
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(options[1]);

    let homeEvent!: KeyboardEvent;
    await act(async () => {
      homeEvent = new win.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
      input.dispatchEvent(homeEvent);
    });
    expect(homeEvent.defaultPrevented).toBe(false);
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(options[1]);

    await act(async () => {
      input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)).toBe(options[0]);
  });

  test("StrategySeg radiogroup supports roving tabIndex and Arrow/Home/End keyboard selection", async () => {
    function Harness() {
      const [strategy, setStrategy] = useState<ComboStrategy>(COMBO_STRATEGIES[0]);
      return <StrategySeg value={strategy} onChange={setStrategy} />;
    }
    await renderNode(<Harness />);
    const radios = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.length).toBeGreaterThan(2);
    expect(radios[0]!.tabIndex).toBe(0);
    expect(radios[1]!.tabIndex).toBe(-1);

    radios[0]!.focus();
    await act(async () => {
      radios[0]!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[1]);

    await act(async () => {
      radios[1]!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(radios[radios.length - 1]!.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios[radios.length - 1]);
  });

  test("SuggestionExcludeProviders links aria-controls and closes on Escape restoring trigger focus", async () => {
    await renderNode(
      <SuggestionExcludeProviders
        providers={["openai", "anthropic"]}
        excluded={[]}
        onChange={async () => true}
      />,
    );
    const trigger = host.querySelector<HTMLButtonElement>(".rb-suggest-exclude-toggle")!;
    expect(trigger.getAttribute("aria-controls")).toBeNull();
    await act(async () => { trigger.click(); });
    const panelId = trigger.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!)!;
    expect(panel).not.toBeNull();

    const checkbox = panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    checkbox.focus();
    await act(async () => {
      checkbox.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.getElementById(panelId!)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test("StrategySeg keeps the first radio tabbable when value is unmatched", async () => {
    await renderNode(<StrategySeg value={"unknown" as ComboStrategy} onChange={() => {}} />);
    const radios = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios[0]!.tabIndex).toBe(0);
    expect(radios.slice(1).every(r => r.tabIndex === -1)).toBe(true);
  });

  test("HelpTip overrides Tooltip display to inline-flex with 24px hit target", async () => {
    await renderNode(<HelpTip label="Order">Explanation</HelpTip>);
    const trigger = host.querySelector<HTMLButtonElement>(".ocx-tooltip")!;
    expect(trigger.style.display).toBe("inline-flex");
    expect(trigger.className).toContain("size-6");
    expect(trigger.className).toContain("focus-visible:outline-highlight");
  });

  test("RetryNotice inserts whitespace before Retry, omits wrapper div when inline, and supports inline-alert", async () => {
    await renderNode(
      <>
        <RetryNotice message="Load failed." onRetry={() => {}} />
        <RetryNotice surface="inline-alert" className="rb-suggest" message="Could not load." onRetry={() => {}} />
      </>,
    );
    const directNotice = host.firstElementChild as HTMLElement;
    expect(directNotice.className).toContain("notice-err");
    expect(directNotice.textContent).toBe("Load failed. Retry");
    const alertCard = host.querySelector<HTMLElement>(".rb-suggest[role='alert']")!;
    expect(alertCard.querySelector(".notice-err")).toBeNull();
    expect(alertCard.textContent).toBe("Could not load. Retry");
  });

  test("SettingRow legacy wrapControl=false keeps toggle controls as direct children of .setting-row", async () => {
    await renderNode(
      <SettingRow
        variant="legacy"
        wrapControl={false}
        label="Auto connect"
        control={<button type="button" className="switch" aria-label="Auto connect" />}
      />,
    );
    const row = host.querySelector<HTMLElement>(".setting-row")!;
    expect(row.querySelector(".setting-controls")).toBeNull();
    expect(row.lastElementChild?.className).toBe("switch");
  });

  test("ProviderMark tiled at 24px paints an opaque background and 6px radius", async () => {
    await renderNode(<ProviderMark provider="openai" size={24} tiled className="rb-icon" />);
    const tile = host.querySelector<HTMLElement>(".rb-icon")!;
    expect(tile.style.width).toBe("24px");
    expect(tile.style.height).toBe("24px");
    expect(tile.style.borderRadius).toBe("6px");
    expect(tile.style.background).not.toBe("transparent");
  });

  test("SubagentDelegationSection surface radiogroup navigates all 4 modes without firing saves, commits on Space/Enter, and restores focus", async () => {
    const saves: UltraModePatch[] = [];
    let finishSave: ((mode: UltraModeState["multiAgentMode"]) => void) | null = null;

    function Harness() {
      const [mode, setMode] = useState<UltraModeState["multiAgentMode"]>("v1");
      const [saving, setSaving] = useState(false);
      const [pending, setPending] = useState<"default" | "v2" | "v2-plaintext" | null>(null);

      const ultraMode: UltraModeState = {
        loaded: true,
        enabled: false,
        multiAgentMode: mode,
        multiAgentV2Enabled: mode === "v2" || mode === "v2-plaintext",
        keepNativeChatGptOnV1: false,
        supportsPlaintextV2Mode: true,
        plaintextAgentMessagesEnabled: mode === "v2-plaintext",
        hintText: null,
        recommendation: null,
      };

      const startSave = (nextMode: UltraModeState["multiAgentMode"]) => {
        setSaving(true);
        // Simulate real browser behavior where disabling a focused radio drops focus to body.
        (document.activeElement as HTMLElement | null)?.blur?.();
        finishSave = resolvedMode => {
          setMode(resolvedMode);
          setSaving(false);
        };
        if (nextMode !== "v1" && nextMode !== "v2") return;
      };

      return (
        <>
          <SubagentDelegationSection
            apiBase=""
            model=""
            effort=""
            efforts={[]}
            available={[]}
            guidanceEnabled={false}
            syncCodexDefaults={false}
            saving={false}
            onSave={() => {}}
            ultraMode={ultraMode}
            ultraSaving={saving}
            onUltraModeSave={patch => {
              saves.push(patch);
              if (patch.multiAgentMode === "default" || patch.multiAgentMode === "v2" || patch.multiAgentMode === "v2-plaintext") {
                setPending(patch.multiAgentMode);
                return;
              }
              if (patch.multiAgentMode === "v1") startSave("v1");
            }}
            ultraLoadFailed={false}
            onUltraModeRetry={() => {}}
            fallback={[]}
            fallbackPollMs={15000}
            fallbackBusy={false}
            availableModels={[]}
            onFallbackChange={() => {}}
            onFallbackPollMsChange={() => {}}
            onFallbackSave={() => {}}
          />
          {pending === "v2-plaintext" && (
            <PlaintextV2ConsentModal
              busy={saving}
              onConfirm={() => { setPending(null); startSave("v2-plaintext"); }}
              onDismiss={() => setPending(null)}
            />
          )}
          {(pending === "default" || pending === "v2") && (
            <SubagentSurfaceWarningModal
              reason="selection"
              mode={pending}
              docsUrl="https://opencodex.me/guides/sub-agent-surface/"
              busy={saving}
              onContinue={() => { const next = pending; setPending(null); startSave(next); }}
              onChooseV1={() => { setPending(null); if (mode !== "v1") startSave("v1"); }}
              onDismiss={() => setPending(null)}
            />
          )}
        </>
      );
    }

    await renderNode(<Harness />);
    const details = host.querySelector<HTMLDetailsElement>("details.swi-advanced")!;
    details.open = true;

    const getRadios = () => [...host.querySelectorAll<HTMLButtonElement>('.models-segmented [role="radio"]')];
    const [v1, base, v2, v2Plain] = getRadios();
    expect(getRadios()).toHaveLength(4);

    // Arrow keys traverse all 4 modes moving focus ONLY, never prematurely firing onUltraModeSave.
    v1!.focus();
    await act(async () => {
      v1!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.activeElement).toBe(base);
    await act(async () => {
      base!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.activeElement).toBe(v2);
    await act(async () => {
      v2!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.activeElement).toBe(v2Plain);
    await act(async () => {
      v2Plain!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.activeElement).toBe(v2);
    expect(saves).toEqual([]);

    // Space commits v2 -> opens SubagentSurfaceWarningModal -> Escape dismiss restores focus to v2 radio.
    await act(async () => {
      v2!.dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(saves).toEqual([{ multiAgentMode: "v2" }]);
    const warningDialog = host.querySelector<HTMLDialogElement>("dialog[data-subagent-surface-reason='selection']")!;
    expect(warningDialog).not.toBeNull();
    await act(async () => {
      warningDialog.dispatchEvent(new win.Event("cancel", { bubbles: false, cancelable: true }) as unknown as Event);
    });
    expect(host.querySelector("dialog[data-subagent-surface-reason='selection']")).toBeNull();
    expect(document.activeElement).toBe(v2);

    // Move to v2-plaintext via End -> Enter opens PlaintextV2ConsentModal -> backdrop click restores focus to v2-plaintext radio.
    await act(async () => {
      v2!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.activeElement).toBe(v2Plain);
    await act(async () => {
      v2Plain!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(saves).toEqual([{ multiAgentMode: "v2" }, { multiAgentMode: "v2-plaintext" }]);
    const consentDialog = host.querySelector<HTMLDialogElement>("dialog[data-plaintext-v2-consent]")!;
    expect(consentDialog).not.toBeNull();
    await act(async () => {
      consentDialog.querySelector<HTMLButtonElement>(".modal-backdrop-dismiss")!.click();
    });
    expect(host.querySelector("dialog[data-plaintext-v2-consent]")).toBeNull();
    expect(document.activeElement).toBe(v2Plain);

    // Confirm v2, wait for save to finish -> focus restores to v2 radio; then Home -> Space saves v1 and restores focus to v1 radio.
    await act(async () => {
      v2Plain!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }) as unknown as Event);
    });
    await act(async () => {
      v2!.dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }) as unknown as Event);
    });
    const confirmWarn = host.querySelector<HTMLDialogElement>("dialog[data-subagent-surface-reason='selection']")!;
    await act(async () => {
      confirmWarn.querySelector<HTMLButtonElement>(".btn-ghost")!.click();
    });
    expect(finishSave).not.toBeNull();
    await act(async () => { finishSave!("v2"); });
    expect(document.activeElement).toBe(v2);

    await act(async () => {
      v2!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(document.activeElement).toBe(v1);
    await act(async () => {
      v1!.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event);
    });
    expect(finishSave).not.toBeNull();
    await act(async () => { finishSave!("v1"); });
    expect(document.activeElement).toBe(v1);
  });

  test("useManagedDialog focuses initialFocusRef past backdrop, handles Escape/backdrop close, and restores focus safely", async () => {
    function SampleDialog({ onClose, handoffTo }: { onClose: () => void; handoffTo?: () => void }) {
      const dialogRef = useRef<HTMLDialogElement>(null);
      const primaryRef = useRef<HTMLButtonElement>(null);
      useManagedDialog(dialogRef, primaryRef);
      return (
        <dialog ref={dialogRef} onCancel={e => { e.preventDefault(); onClose(); }}>
          <button type="button" className="modal-backdrop-dismiss" tabIndex={-1} onClick={onClose}>Close</button>
          <div>
            <button ref={primaryRef} type="button" className="primary-action" onClick={() => { handoffTo?.(); onClose(); }}>
              Confirm
            </button>
          </div>
        </dialog>
      );
    }

    function Harness() {
      const [open, setOpen] = useState(false);
      const [handoff, setHandoff] = useState(false);
      const headingRef = useRef<HTMLHeadingElement>(null);
      return (
        <>
          <button type="button" className="trigger-btn" onClick={() => { setHandoff(false); setOpen(true); }}>Open</button>
          <button type="button" className="handoff-trigger" onClick={() => { setHandoff(true); setOpen(true); }}>Open Handoff</button>
          <h2 ref={headingRef} tabIndex={-1} className="post-confirm-target">Detail</h2>
          {open && (
            <SampleDialog
              onClose={() => setOpen(false)}
              handoffTo={handoff ? () => { headingRef.current?.focus(); } : undefined}
            />
          )}
        </>
      );
    }

    await renderNode(<Harness />);
    const trigger = host.querySelector<HTMLButtonElement>(".trigger-btn")!;
    const handoffTrigger = host.querySelector<HTMLButtonElement>(".handoff-trigger")!;
    const heading = host.querySelector<HTMLHeadingElement>(".post-confirm-target")!;

    // 1. Open from trigger -> initialFocusRef gets focus (past backdrop button); Escape restores focus to trigger.
    trigger.focus();
    await act(async () => { trigger.click(); });
    const dialog1 = host.querySelector<HTMLDialogElement>("dialog")!;
    expect(dialog1.open).toBe(true);
    expect(document.activeElement).toBe(dialog1.querySelector(".primary-action"));
    await act(async () => {
      dialog1.dispatchEvent(new win.Event("cancel", { bubbles: false, cancelable: true }) as unknown as Event);
    });
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 2. Backdrop click closes dialog and restores focus to trigger.
    trigger.focus();
    await act(async () => { trigger.click(); });
    const dialog2 = host.querySelector<HTMLDialogElement>("dialog")!;
    await act(async () => {
      dialog2.querySelector<HTMLButtonElement>(".modal-backdrop-dismiss")!.click();
    });
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // 3. Intentional focus handoff outside dialog before unmount is NOT stolen back to trigger.
    handoffTrigger.focus();
    await act(async () => { handoffTrigger.click(); });
    const dialog3 = host.querySelector<HTMLDialogElement>("dialog")!;
    await act(async () => {
      dialog3.querySelector<HTMLButtonElement>(".primary-action")!.click();
    });
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(heading);
  });
});
