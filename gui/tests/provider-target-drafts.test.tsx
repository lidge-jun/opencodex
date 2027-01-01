import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, useEffect, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";
import ProviderJsonEditor from "../src/components/provider-workspace/ProviderJsonEditor";
import ProviderDetails from "../src/components/provider-workspace/ProviderDetails";
import ProviderSettings from "../src/components/provider-workspace/ProviderSettings";
import { LanguageProvider } from "../src/i18n/provider";
import { useJsonConfigEditor, type Config } from "../src/hooks/useJsonConfigEditor";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";
import { createProviderDraftStore } from "../src/provider-workspace/target-drafts";
import { configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import { useProvidersCrud } from "../src/pages/use-providers-crud";
import AddProviderModal from "../src/components/AddProviderModal";

let dom: DomHarness;
let win: Window;
let root: Root | undefined;
let host: HTMLElement;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  dom = installDom({ url: "http://localhost/#providers", navigatorLanguage: "en-US", windowGlobals: ["sessionStorage", "HTMLElement"], createHost: true });
  win = dom.window;
  host = dom.host;
});

afterEach(async () => {
  try {
    await dom.unmount(root);
  } finally {
    try {
      root = undefined;
      globalThis.fetch = originalFetch;
    } finally {
      await dom.teardown();
    }
  }
});

async function render(node: React.ReactNode): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  if (!root) {
    root = createRoot(host);
    await act(async () => { root!.render(<LanguageProvider>{node}</LanguageProvider>); });
    return;
  }
  await act(async () => { root!.render(<LanguageProvider>{node}</LanguageProvider>); });
}

function item(target: "a" | "b", note: string): WorkspaceItem {
  return {
    name: "shared-provider",
    adapter: "openai-chat",
    baseUrl: `https://${target}.example.test/v1`,
    hasApiKey: true,
    authMode: "key",
    note,
  } as WorkspaceItem;
}

function relayTargets(apiBase: string, origin: string) {
  const base = standaloneApiTargets(apiBase);
  return {
    ...base,
    connected: true,
    shared: { ...base.shared, baseUrl: apiBase, serverOrigin: origin, transport: "relay" as const },
    apiKeyId: "fixture-key",
    relayTargetCheck: "expected-target-v1" as const,
  };
}

function noteField(): HTMLTextAreaElement {
  const field = host.querySelector<HTMLTextAreaElement>(".pwi-settings-textarea");
  expect(field).toBeTruthy();
  return field!;
}

async function typeNote(value: string): Promise<void> {
  const field = noteField();
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

function button(label: string): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label);
}

function saveButton(): HTMLButtonElement {
  const save = host.querySelector<HTMLButtonElement>(".pwi-settings-sticky-bar .btn-primary");
  expect(save).toBeTruthy();
  return save!;
}

describe("Provider Settings drafts are scoped to their dashboard target", () => {
  test("a same-name provider on another target neither inherits nor loses the first target's draft", async () => {
    const store = createProviderDraftStore();
    const update = async () => ({ ok: true });
    await render(<ProviderSettings item={item("a", "saved A")} targetKey="/a" draftStore={store} onUpdateProvider={update} />);
    await typeNote("draft for A");
    expect(host.textContent).toContain("unsaved changes");

    await render(<ProviderSettings item={item("b", "saved B")} targetKey="/b" draftStore={store} onUpdateProvider={update} />);
    expect(noteField().value).toBe("saved B");
    expect(host.textContent).not.toContain("unsaved changes");

    await render(<ProviderSettings item={item("a", "saved A")} targetKey="/a" draftStore={store} onUpdateProvider={update} />);
    expect(noteField().value).toBe("draft for A");
    expect(host.textContent).toContain("unsaved changes");
  });

  test("a link back to Settings dismisses the leave dialog and keeps the draft", async () => {
    globalThis.fetch = (async () => Response.json({})) as typeof fetch;
    const store = createProviderDraftStore();
    const follow = (token: number, tab: "settings" | "models") => render(
      <ProviderDetails item={item("a", "saved A")} availableModels={[]} hasLiveModels={false} selectedModels={[]} modelRows={[]}
        modelRevision="r1" modelRowsReady onOpenModels={() => {}} onDeselect={() => {}} apiBase="" targetKey="/a" draftStore={store}
        onUpdateProvider={async () => ({ ok: true })} linkFocus={{ token, provider: "shared-provider", tab, field: null }} />,
    );
    await follow(1, "settings");
    await typeNote("my draft");
    await follow(2, "models");
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    await follow(3, "settings");
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(noteField().value).toBe("my draft");
  });

  test("a changed saved baseline is a conflict that needs an explicit choice", async () => {
    const store = createProviderDraftStore();
    const update = async () => ({ ok: true });
    await render(<ProviderSettings item={item("a", "saved A")} targetKey="/a" draftStore={store} onUpdateProvider={update} />);
    await typeNote("my draft");
    await render(<ProviderSettings item={item("b", "saved B")} targetKey="/b" draftStore={store} onUpdateProvider={update} />);
    await render(<ProviderSettings item={item("a", "changed on A")} targetKey="/a" draftStore={store} onUpdateProvider={update} />);

    expect(host.textContent).toContain("saved settings changed");
    expect(saveButton().disabled).toBe(true);
    await act(async () => { button("Use saved values")!.click(); });
    expect(noteField().value).toBe("changed on A");
    expect(host.textContent).not.toContain("saved settings changed");
    expect(host.textContent).not.toContain("unsaved changes");
  });

});

type Editor = ReturnType<typeof useJsonConfigEditor>;
let latestEditor: Editor | null = null;

function config(target: "a" | "b", note: string): Config {
  return {
    port: 0,
    defaultProvider: "shared-provider",
    providers: { "shared-provider": { adapter: "openai-chat", baseUrl: `https://${target}.example.test/v1`, note } },
  } as Config;
}

function EditorHarness({ apiBase, targetKey, value, notifications }: {
  apiBase: string;
  targetKey?: string;
  value: Config;
  notifications: Array<{ message: string; ok?: boolean }>;
}) {
  useEffect(() => { configureApiTargets(standaloneApiTargets(apiBase)); }, [apiBase]);
  const editor = useJsonConfigEditor({
    apiBase,
    targetKey,
    config: value,
    notify: (message, ok) => { notifications.push({ message, ok }); },
    fetchConfig: async () => {},
    fetchProviderQuotas: async () => {},
    onSaved: () => {},
    t: key => key,
  });
  useEffect(() => { latestEditor = editor; }, [editor]);
  return (
    <ProviderJsonEditor
      editor={{
        open: editor.jsonEditorOpen,
        draft: editor.draft,
        isDirty: editor.jsonIsDirty,
        onDraftChange: editor.setDraft,
        onSave: editor.saveConfig,
        onClose: editor.requestCloseJsonEditor,
        onRestore: editor.restoreJsonEditor,
        conflict: editor.jsonConflict,
        onUseSaved: editor.useSavedJsonValues,
        onKeepDraft: editor.keepJsonDraft,
      }}
      providerName="Providers"
      saving={editor.jsonSaving}
      onSave={() => { void editor.saveConfig(); }}
    />
  );
}

describe("Provider JSON drafts are scoped to their dashboard target", () => {
  test("a same-field edit on both sides is an explicit conflict, not a silent overwrite", async () => {
    const notifications: Array<{ message: string; ok?: boolean }> = [];
    globalThis.fetch = (async () => Response.json({ success: true })) as typeof fetch;
    await render(<EditorHarness apiBase="/a" value={config("a", "saved A")} notifications={notifications} />);
    await act(async () => { latestEditor!.openJsonEditor(); });
    const draft = JSON.parse(latestEditor!.draft);
    draft.providers["shared-provider"].note = "my draft";
    await act(async () => { latestEditor!.setDraft(JSON.stringify(draft, null, 2)); });
    const external = config("a", "external edit");
    await render(<EditorHarness apiBase="/a" value={external} notifications={notifications} />);
    await act(async () => { button("Keep my draft")!.click(); });

    expect(latestEditor!.jsonConflicts).toEqual(["providers.shared-provider.note"]);
    expect(JSON.parse(latestEditor!.draft).providers["shared-provider"].note).toBe("my draft");
    expect(button("Save")?.disabled).toBe(true);
    const resolved = JSON.parse(latestEditor!.draft);
    resolved.providers["shared-provider"].note = "external edit";
    resolved.providers["shared-provider"].baseUrl = "https://resolved.example.test/v1";
    await act(async () => { latestEditor!.setDraft(JSON.stringify(resolved, null, 2)); });
    expect(latestEditor!.jsonConflicts).toEqual([]);
    expect(button("Save")?.disabled).toBe(false);
  });

  test("Restore during a conflict restores the latest saved values", async () => {
    const notifications: Array<{ message: string; ok?: boolean }> = [];
    globalThis.fetch = (async () => Response.json({ success: true })) as typeof fetch;
    await render(<EditorHarness apiBase="/a" value={config("a", "saved A")} notifications={notifications} />);
    await act(async () => { latestEditor!.openJsonEditor(); });
    const draft = JSON.parse(latestEditor!.draft);
    draft.providers["shared-provider"].note = "my draft";
    await act(async () => { latestEditor!.setDraft(JSON.stringify(draft, null, 2)); });
    const external = config("a", "external edit");
    await render(<EditorHarness apiBase="/a" value={external} notifications={notifications} />);
    await act(async () => { button("Restore")!.click(); });

    expect(JSON.parse(latestEditor!.draft).providers["shared-provider"].note).toBe("external edit");
    expect(latestEditor!.jsonConflict).toBe(false);
  });

  test("Save from the leave dialog still refuses a conflicted draft", async () => {
    const notifications: Array<{ message: string; ok?: boolean }> = [];
    let puts = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") puts += 1;
      return Response.json({ success: true });
    }) as typeof fetch;
    await render(<EditorHarness apiBase="/a" value={config("a", "saved A")} notifications={notifications} />);
    await act(async () => { latestEditor!.openJsonEditor(); });
    const draft = JSON.parse(latestEditor!.draft);
    draft.providers["shared-provider"].note = "my draft";
    await act(async () => { latestEditor!.setDraft(JSON.stringify(draft, null, 2)); });
    await render(<EditorHarness apiBase="/a" value={config("a", "external edit")} notifications={notifications} />);
    await act(async () => { latestEditor!.requestCloseJsonEditor(); });
    expect(latestEditor!.jsonLeaveOpen).toBe(true);
    let saved = true;
    await act(async () => { saved = await latestEditor!.saveConfig(); });

    expect(saved).toBe(false);
    expect(puts).toBe(0);
    expect(notifications.at(-1)).toEqual({ message: "pws.draftConflictResolveFirst", ok: false });
  });

});

describe("a render gap cannot retarget a provider mutation", () => {
  test("a remove confirmation opened on one target cannot delete on another, including A-B-A", async () => {
    const deletes: string[] = [];
    let crud!: ReturnType<typeof useProvidersCrud>;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (init?.method === "DELETE") {
        deletes.push(path);
        return Response.json({ success: true });
      }
      return Response.json({});
    }) as typeof fetch;
    function Harness({ base = "/same", target = "hub-a" }: { base?: string; target?: string }) {
      const controller = useProvidersCrud({
        apiBase: base, targetKey: target, t: label => label,
        removeBusyRef: { current: false } as React.MutableRefObject<boolean>,
        workspaceSelected: null, setWorkspaceSelected: () => {}, setRemoveConfirmName: () => {},
        notify: () => {}, fetchConfig: async () => {}, fetchOauth: async () => {}, fetchProviderQuotas: async () => {},
      });
      useLayoutEffect(() => { crud = controller; });
      return null;
    }
    configureApiTargets(relayTargets("/same", "hub-a"));
    await render(<Harness />);
    await act(async () => { await crud.removeProvider("provider-a"); });
    // The dialog is open on A; the page re-renders on B before the user confirms.
    configureApiTargets(relayTargets("/same", "hub-b"));
    await render(<Harness target="hub-b" />);
    await act(async () => { await crud.confirmRemoveProvider("provider-a"); });
    // Back on A, the same confirmation is older than the current generation.
    configureApiTargets(relayTargets("/same", "hub-a"));
    await render(<Harness target="hub-a" />);
    await act(async () => { await crud.confirmRemoveProvider("provider-a"); });
    expect(deletes).toEqual([]);
  });

  test("an Add Provider POST accepted on the old target does not select on the new target", async () => {
    let release!: (response: Response) => void;
    const added: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/same/api/providers" && init?.method === "POST") {
        return new Promise<Response>(resolve => { release = resolve; });
      }
      if (path.endsWith("/api/oauth/providers") || path.endsWith("/api/provider-presets")) return Response.json({ providers: [] });
      if (path.endsWith("/api/usage")) return Response.json({ providers: [] });
      return Response.json({});
    }) as typeof fetch;
    configureApiTargets(relayTargets("/same", "hub-a"));
    await render(
      <AddProviderModal apiBase="/same" targetKey="hub-a" existingNames={[]} initialCustom
        onClose={() => {}} onAdded={name => added.push(name)} />,
    );
    await act(async () => { await new Promise(resolve => win.setTimeout(resolve, 30)); });
    const inputs = host.querySelectorAll<HTMLInputElement>(".modal-card input");
    const setValue = (input: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    await act(async () => { setValue(inputs[0]!, "added-on-a"); setValue(inputs[1]!, "https://a.example.test/v1"); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".modal-card .btn-primary")!.click(); await Promise.resolve(); });
    // The module target moves before the modal re-renders.
    configureApiTargets(relayTargets("/same", "hub-b"));
    await act(async () => { release(Response.json({ ok: true })); await new Promise(resolve => win.setTimeout(resolve, 20)); });
    expect(added).toEqual([]);
  });
});
