import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, StrictMode } from "react";
import { flushSync } from "react-dom";
import type { Root } from "react-dom/client";
import { type ComboItem, draftEquals, parseComboList, providerQuotaStatesFromReports, toPutBody } from "../src/combo-workspace-data";
import ComboWorkspace from "../src/components/ComboWorkspace";
import { AddComboModal } from "../src/components/combo-workspace-add-modal";
import { ComboRoutingEditor } from "../src/components/combo-workspace-fallback";
import { applySavedTargetOrder, mergeComboDraft } from "../src/components/combo-workspace-merge";
import { LanguageProvider } from "../src/i18n/provider";
import { chooseOption, selectTrigger } from "./helpers/custom-select";

const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

const combos: ComboItem[] = [
  {
    id: "alpha",
    model: "combo/alpha",
    alias: null,
    nativeAlias: false,
    displayName: null,
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: null,
    targets: [{ provider: "openai", model: "gpt-5", clientKey: "ct-a" }],
  },
  {
    id: "beta",
    model: "combo/beta",
    alias: null,
    nativeAlias: false,
    displayName: null,
    strategy: "failover",
    stickyLimit: 1,
    defaultEffort: null,
    targets: [{ provider: "openai", model: "gpt-5", clientKey: "ct-b" }],
  },
];

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map((key) => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

async function flushTimers() {
  await act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!
    .set!.call(input, value);
  input.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
}

function railButton(container: HTMLElement, model: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>(".combos-workspace-rail-row")]
    .find((row) => row.querySelector(".combos-workspace-rail-name")?.textContent === model);
  if (!button) throw new Error(`rail row not found: ${model}`);
  return button;
}

test("target speed rules can be created, reloaded, edited, and cleared", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const primary = { provider: "openai", model: "gpt-5", clientKey: "ct-primary" };
  const fallback = { provider: "api", model: "backup", clientKey: "ct-backup" };
  const initialDraft = { ...combos[0]!, targets: [primary, fallback] };
  const providerQuotaStates = {};
  const providers = [{ name: "openai" }, { name: "api" }];
  const models = [{ provider: "openai", id: "gpt-5" }, { provider: "openai", id: "replacement" }, { provider: "api", id: "backup" }];
  const writes: ReturnType<typeof toPutBody>[] = [];
  const onSave = (item: ComboItem, stored?: ComboItem | null) => {
    const body = toPutBody(item, { stored });
    writes.push(body);
    const [saved] = parseComboList({ combos: [{ ...body.combo, id: item.id }] });
    return { ok: true, item: saved! };
  };
  const policy = () => [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
    .find(button => button.textContent === "Set speeds per target")!;
  const tier = (index: number, speed: "fast" | "ultrafast") =>
    container.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][value="${speed}"]`)[index]!;
  try {
    await act(async () => root.render(<LanguageProvider>
      <AddComboModal existingIds={[]} existingAliases={[]} providerMap={{ openai: {}, api: {} }}
        providerQuotaStates={providerQuotaStates} providers={providers} models={models}
        initialDraft={initialDraft} onClose={() => {}} onSubmit={async item => onSave(item, null)} />
    </LanguageProvider>));
    expect(policy().getAttribute("aria-checked")).toBe("false");
    await act(async () => { policy().click(); });
    await act(async () => { tier(0, "fast").click(); });
    await act(async () => { tier(0, "ultrafast").click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>("dialog .cwi-modal-actions .btn-primary")!.click(); });
    expect(writes[0]?.combo.targets).toEqual([
      { provider: "openai", model: "gpt-5", speedTiers: ["fast", "ultrafast"] },
      { provider: "api", model: "backup", speedTiers: [] },
    ]);

    const stored = parseComboList({ combos: [{ ...writes[0]!.combo, id: initialDraft.id }] });
    await act(async () => root.render(<LanguageProvider>
      <ComboWorkspace combos={stored} providerQuotaStates={providerQuotaStates} providers={providers}
        models={models} onRefresh={() => {}} onAdd={() => {}} adding={false}
        onCloseAdd={() => {}} onCreated={() => {}} onRemove={async () => ({ ok: true })}
        onSave={async (item, _isCreate, _renameFrom, before) => onSave(item, before)} />
    </LanguageProvider>));
    await act(async () => { railButton(container, "combo/alpha").click(); });
    await flushTimers();
    expect(policy().getAttribute("aria-checked")).toBe("true");
    expect(tier(0, "fast").checked).toBe(true);
    expect(tier(0, "ultrafast").checked).toBe(true);
    expect(tier(1, "ultrafast").checked).toBe(false);

    await act(async () => { tier(0, "fast").click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
    expect(writes[1]?.combo.targets.map(target => target.speedTiers)).toEqual([["ultrafast"], []]);
    // Let the saved baseline sync before the next user interaction.
    await flushTimers();

    await chooseOption(selectTrigger(container, '[role="combobox"][aria-label="Model"]'), "replacement");
    expect(tier(0, "ultrafast").checked).toBe(false);
    await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
    expect(writes[2]?.combo.targets[0]).toEqual({ provider: "openai", model: "replacement", speedTiers: [] });

    await act(async () => { policy().click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
    expect(writes[3]?.combo.targets.every(target => !Object.hasOwn(target, "speedTiers"))).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("Strict Mode: edit, revert, and unsaved navigation keep dirty state coherent", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;

  await act(async () => {
    root = createRoot(container);
    root.render(
      <StrictMode>
        <LanguageProvider>
          <ComboWorkspace
            combos={combos}
            providerQuotaStates={{ openai: "available" }}
            providers={[{ name: "openai" }]}
            models={[{ provider: "openai", id: "gpt-5" }]}
            loading={false}
            onRefresh={() => {}}
            onSave={async () => ({ ok: true })}
            onRemove={async () => ({ ok: true })}
            onAdd={() => {}}
            adding={false}
            onCloseAdd={() => {}}
            onCreated={() => {}}
          />
        </LanguageProvider>
      </StrictMode>,
    );
  });
  await flushTimers();

  await act(async () => {
    railButton(container, "combo/alpha").click();
  });
  await flushTimers();

  const aliasInput = container.querySelector<HTMLInputElement>("#cwi-edit-alias")!;
  expect(aliasInput).toBeTruthy();

  await act(async () => {
    setInputValue(aliasInput, "edited-alias");
  });
  expect(aliasInput.value).toBe("edited-alias");

  await act(async () => {
    railButton(container, "combo/beta").click();
  });
  expect(container.querySelector("#cwi-unsaved-title")).toBeTruthy();

  const keepButton = container.querySelector<HTMLButtonElement>('[data-testid="cwi-unsaved-keep"]');
  expect(keepButton).toBeTruthy();
  await act(async () => {
    keepButton!.click();
  });
  expect(container.querySelector("#cwi-unsaved-title")).toBeNull();
  expect(container.querySelector<HTMLInputElement>("#cwi-edit-alias")?.value).toBe("edited-alias");

  await act(async () => {
    railButton(container, "combo/beta").click();
  });
  expect(container.querySelector("#cwi-unsaved-title")).toBeTruthy();

  const discardButton = container.querySelector<HTMLButtonElement>('[data-testid="cwi-unsaved-discard"]');
  expect(discardButton).toBeTruthy();
  await act(async () => {
    discardButton!.click();
  });
  await flushTimers();
  expect(container.querySelector("#cwi-unsaved-title")).toBeNull();
  expect(container.querySelector(".combos-workspace-detail-title")?.textContent).toBe("combo/beta");

  await act(async () => {
    railButton(container, "combo/alpha").click();
  });
  await flushTimers();

  const aliasAgain = container.querySelector<HTMLInputElement>("#cwi-edit-alias")!;
  await act(async () => {
    setInputValue(aliasAgain, "temp");
  });
  await act(async () => {
    setInputValue(aliasAgain, "");
  });
  expect(aliasAgain.value).toBe("");

  await act(async () => {
    railButton(container, "combo/beta").click();
  });
  expect(container.querySelector("#cwi-unsaved-title")).toBeNull();
  expect(container.querySelector(".combos-workspace-detail-title")?.textContent).toBe("combo/beta");

  await act(async () => {
    root.unmount();
  });
  container.remove();
});

test("dirty Save disables for exhausted targets and re-enables on quota recovery", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const now = Date.now();
  const display = { provider: "openai", updatedAt: now,
    quota: { updatedAt: now, customWindows: [{ label: "Search", percent: 100 }] } };
  const render = (routingQuota?: Record<string, unknown>) => (
    <LanguageProvider>
      <ComboWorkspace
        combos={combos}
        providerQuotaStates={providerQuotaStatesFromReports([{ ...display, routingQuota }], now)}
        providers={[{ name: "openai" }]}
        models={[{ provider: "openai", id: "gpt-5" }]}
        loading={false}
        onRefresh={() => {}}
        onSave={async () => ({ ok: true })}
        onRemove={async () => ({ ok: true })}
        onAdd={() => {}}
        adding={false}
        onCloseAdd={() => {}}
        onCreated={() => {}}
      />
    </LanguageProvider>
  );

  await act(async () => { root.render(render({ state: "exhausted", updatedAt: now, validUntil: now + 60_000 })); });
  await flushTimers();
  await act(async () => { railButton(container, "combo/alpha").click(); });
  await flushTimers();
  await act(async () => {
    setInputValue(container.querySelector<HTMLInputElement>("#cwi-edit-alias")!, "dirty");
  });

  expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
  expect(container.textContent).toContain("All enabled targets are out of quota");

  await act(async () => { root.render(render()); });
  expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(false);
  expect(container.textContent).not.toContain("All enabled targets are out of quota");

  await act(async () => { root.render(render({ state: "available", updatedAt: now, validUntil: now + 60_000 })); });
  expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(false);
  expect(container.textContent).not.toContain("All enabled targets are out of quota");

  await act(async () => { root.unmount(); });
  container.remove();
});

test.each(["before reset", "after reset"] as const)("cleared paid-call settings stay cleared when Save is clicked %s", async order => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const bodies: ReturnType<typeof toPutBody>[] = [];
  const loaded: ComboItem = {
    ...combos[0]!, id: "window", model: "combo/window", allowMeteredTargets: true,
    targets: [{ provider: "openai", model: "gpt-5", metered: true, clientKey: "ct-window" }],
  };
  const cleared: ComboItem = { ...loaded, allowMeteredTargets: undefined, targets: [{ ...loaded.targets[0]!, metered: undefined }] };
  let root!: Root;
  const render = (list: ComboItem[]) => root.render(
    <LanguageProvider>
      <ComboWorkspace
        combos={list}
        providerQuotaStates={{ openai: "available" }}
        providers={[{ name: "openai" }]}
        models={[{ provider: "openai", id: "gpt-5" }]}
        loading={false}
        onRefresh={() => {}}
        onSave={async (item, _isCreate, _renameFrom, stored) => {
          bodies.push(toPutBody(item, { stored }));
          return { ok: true };
        }}
        onRemove={async () => ({ ok: true })}
        onAdd={() => {}}
        adding={false}
        onCloseAdd={() => {}}
        onCreated={() => {}}
      />
    </LanguageProvider>,
  );
  await act(async () => { root = createRoot(container); render([loaded]); });
  await flushTimers();
  await act(async () => { railButton(container, "combo/window").click(); });
  await flushTimers();
  const save = container.querySelector<HTMLButtonElement>("#cwi-edit-save")!;
  if (order === "before reset") {
    await act(async () => {
      // Commit the poll and click in the same JS task: the scheduled reset cannot run between them.
      flushSync(() => render([cleared]));
      expect(save.disabled).toBe(false);
      save.click();
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.combo).not.toHaveProperty("allowMeteredTargets");
    expect(bodies[0]!.combo.targets).toEqual([{ provider: "openai", model: "gpt-5" }]);
  } else {
    await act(async () => { render([cleared]); });
    await flushTimers();
    expect(save.disabled).toBe(true);
    await act(async () => { save.click(); });
    expect(bodies).toEqual([]);
  }

  await act(async () => { root.unmount(); });
  container.remove();
});

test("a switch turned on right after a combo opens survives the editor's first render", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <ComboWorkspace
          combos={combos}
          providerQuotaStates={{ openai: "available" }}
          providers={[{ name: "openai" }]}
          models={[{ provider: "openai", id: "gpt-5" }]}
          loading={false}
          onRefresh={() => {}}
          onSave={async () => ({ ok: true })}
          onRemove={async () => ({ ok: true })}
          onAdd={() => {}}
          adding={false}
          onCloseAdd={() => {}}
          onCreated={() => {}}
        />
      </LanguageProvider>,
    );
  });
  await flushTimers();
  const quotaOnly = () => [...container.querySelectorAll<HTMLButtonElement>("[role=switch]")]
    .find(button => button.textContent?.trim() === "Switch only when quota runs out")!;
  // No timer runs between opening the combo and the click.
  await act(async () => { railButton(container, "combo/alpha").click(); });
  await act(async () => { quotaOnly().click(); });
  await flushTimers();
  expect(quotaOnly().getAttribute("aria-checked")).toBe("true");

  await act(async () => { root.unmount(); });
  container.remove();
});

test("the route preview asks again when a provider's configuration changes", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const requests: string[] = [];
  let enabled = false;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({ routes: { "backup/m": enabled ? { provider: "backup", model: "m", requiresConsent: false } : null } });
  }) as typeof fetch;
  const draft: ComboItem = { ...combos[0]!, quotaOnlyFallback: true, targets: [{ provider: "backup", model: "m", clientKey: "ct-backup" }] };
  const render = (disabled: boolean) => root.render(
    <LanguageProvider>
      <ComboRoutingEditor apiBase="http://api.test" draft={draft} providers={[{ name: "backup", disabled, comboBilling: "local" }]}
        models={[{ provider: "backup", id: "m" }]} capabilityModels={[]} providerQuotaStates={{}} disabled={false} onChange={() => {}} />
    </LanguageProvider>,
  );
  const settle = () => act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 20)); });
  let root!: Root;
  try {
    await act(async () => { root = createRoot(container); render(true); });
    await settle();
    expect(container.querySelector(".cwi-preview")?.textContent).toContain("Provider unavailable");
    enabled = true;
    await act(async () => { render(false); });
    await settle();
    expect(requests).toHaveLength(2);
    expect(container.querySelector(".cwi-preview")?.textContent).not.toContain("Provider unavailable");
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("the route preview refreshes when the redirect configuration changes", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const previousFetch = globalThis.fetch;
  let destination = "old";
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    return Response.json({ routes: { "backup/m": { provider: "backup", model: destination, requiresConsent: false } } });
  }) as typeof fetch;
  const draft: ComboItem = { ...combos[0]!, targets: [{ provider: "backup", model: "m", clientKey: "ct-backup" }] };
  const root = createRoot(container);
  const render = (routingRevision: string) => root.render(<LanguageProvider>
    <ComboRoutingEditor apiBase="http://api.test" draft={draft} providers={[{ name: "backup" }]}
      models={[]} capabilityModels={[]} providerQuotaStates={{}} disabled={false} onChange={() => {}} routingRevision={routingRevision} />
  </LanguageProvider>);
  try {
    await act(async () => { render("old"); });
    await flushTimers();
    expect(container.querySelector(".cwi-preview")?.textContent).toContain("old");
    destination = "new";
    await act(async () => { render("new"); });
    await flushTimers();
    expect(requests).toBe(2);
    expect(container.querySelector(".cwi-preview")?.textContent).toContain("new");
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("the route preview says when it shows configured targets because routes are not checked", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let failPending!: (reason: Error) => void;
  const answers = [
    () => new Promise<Response>((_resolve, reject) => { failPending = reject; }),
    () => Promise.resolve(Response.json({ combos: [] })),
    () => Promise.resolve(Response.json({ routes: { "backup/m": { provider: "backup", model: "m", requiresConsent: false } } })),
  ];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (async () => answers.shift()!()) as unknown as typeof fetch;
  const draft: ComboItem = { ...combos[0]!, quotaOnlyFallback: true, targets: [{ provider: "backup", model: "m", clientKey: "ct-backup" }] };
  const render = (baseUrl: string) => root.render(
    <LanguageProvider>
      <ComboRoutingEditor apiBase={baseUrl} draft={draft} providers={[{ name: "backup", comboBilling: "local" }]}
        models={[{ provider: "backup", id: "m" }]} capabilityModels={[]} providerQuotaStates={{}} disabled={false} onChange={() => {}} />
    </LanguageProvider>,
  );
  const settle = () => act(async () => { await new Promise<void>(resolve => testWindow.setTimeout(resolve, 20)); });
  const note = () => container.querySelector(".cwi-preview-note")?.textContent;
  let root!: Root;
  try {
    await act(async () => { root = createRoot(container); render("http://offline.test"); });
    await settle();
    expect(note()).toContain("Routes have not been checked");
    await act(async () => { failPending(new TypeError("offline")); });
    await settle();
    expect(note()).toContain("Routes have not been checked");
    await act(async () => { render("http://older.test"); });
    await settle();
    expect(note()).toContain("Routes have not been checked");
    await act(async () => { render("http://current.test"); });
    await settle();
    expect(note()).not.toContain("Routes have not been checked");
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("a refreshed editor never restores paid-call settings the CLI cleared", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const bodies: ReturnType<typeof toPutBody>[] = [];
  const loaded: ComboItem = {
    ...combos[0]!, id: "paid", model: "combo/paid", allowMeteredTargets: true,
    targets: [{ provider: "openai", model: "gpt-5", metered: true, clientKey: "ct-paid" }],
  };
  const cleared: ComboItem = { ...loaded, allowMeteredTargets: undefined, targets: [{ ...loaded.targets[0]!, metered: undefined }] };
  const render = (list: ComboItem[]) => root.render(
    <LanguageProvider>
      <ComboWorkspace
        combos={list}
        providerQuotaStates={{ openai: "available" }}
        providers={[{ name: "openai" }]}
        models={[{ provider: "openai", id: "gpt-5" }]}
        loading={false}
        onRefresh={() => {}}
        onSave={async (item, _isCreate, _renameFrom, stored) => {
          bodies.push(toPutBody(item, { stored }));
          return { ok: true };
        }}
        onRemove={async () => ({ ok: true })}
        onAdd={() => {}}
        adding={false}
        onCloseAdd={() => {}}
        onCreated={() => {}}
      />
    </LanguageProvider>,
  );
  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    render([loaded]);
  });
  await flushTimers();
  await act(async () => { railButton(container, "combo/paid").click(); });
  await flushTimers();

  // The dashboard poll returns the combo after the CLI removed its paid-call settings.
  await act(async () => { render([cleared]); });
  await flushTimers();
  await act(async () => { setInputValue(container.querySelector<HTMLInputElement>("#cwi-edit-alias")!, "renamed"); });
  await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });

  expect(bodies).toHaveLength(1);
  expect(bodies[0]!.combo.alias).toBe("renamed");
  expect(bodies[0]!.combo).not.toHaveProperty("allowMeteredTargets");
  expect(bodies[0]!.combo.targets).toEqual([{ provider: "openai", model: "gpt-5" }]);

  await act(async () => { root.unmount(); });
  container.remove();
});

test("remote changes merge untouched fields and retain conflicting draft edits", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const loaded = { ...combos[0]!, displayName: "original", allowMeteredTargets: true };
  const root = createRoot(container);
  const render = (item: ComboItem) => root.render(<LanguageProvider><ComboWorkspace
    combos={[item, combos[1]!]} providerQuotaStates={{ openai: "available" }}
    providers={[{ name: "openai" }]} models={[{ provider: "openai", id: "gpt-5" }]}
    loading={false} onRefresh={() => {}} onSave={async () => ({ ok: true })}
    onRemove={async () => ({ ok: true })} onAdd={() => {}} adding={false}
    onCloseAdd={() => {}} onCreated={() => {}} /></LanguageProvider>);
  try {
    await act(async () => { render(loaded); });
    await act(async () => { railButton(container, "combo/alpha").click(); });
    await act(async () => { setInputValue(container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!, "my edit"); });
    await act(async () => { render({ ...loaded, allowMeteredTargets: undefined }); });
    await flushTimers();
    expect(container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!.value).toBe("my edit");
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(false);
    await act(async () => { render({ ...loaded, allowMeteredTargets: undefined, displayName: "remote edit" }); });
    await flushTimers();
    expect(container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!.value).toBe("my edit");
    expect(container.textContent).toContain("These fields changed on both sides");
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
    const keep = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Keep my draft")!;
    await act(async () => { keep.click(); });
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(false);
    await act(async () => { render({ ...loaded, allowMeteredTargets: undefined, displayName: "new server edit" }); });
    await flushTimers();
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
    const useSaved = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Use saved values")!;
    await act(async () => { useSaved.click(); });
    expect(container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!.value).toBe("new server edit");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("reordered targets preserve remote metering and roster changes in the PUT", () => {
  const a = { provider: "openai", model: "a", metered: false };
  const b = { provider: "openai", model: "b" };
  const c = { provider: "openai", model: "c", metered: true };
  const previous = { ...combos[0]!, targets: [a, b] };
  const local = { ...previous, targets: [b, a] };
  const reorderedRemote = { ...previous, targets: [{ ...a, metered: true }, b] };
  const reordered = mergeComboDraft(previous, local, reorderedRemote);
  expect(reordered.merged.targets.map(t => t.model)).toEqual(["b", "a"]);
  expect(reordered.merged.targets[1]!.metered).toBe(true);
  expect(toPutBody(reordered.merged, { stored: reorderedRemote }).combo.targets[1]!.metered).not.toBe(false);
  const remote = { ...previous, targets: [{ ...a, metered: true }, c] };
  const result = mergeComboDraft(previous, local, remote);
  expect(result.merged.targets.map(t => t.model)).toEqual(["a", "c"]);
  expect(result.merged.targets[0]!.metered).toBe(true);
  expect(toPutBody(result.merged, { stored: remote }).combo.targets[0]!.metered).not.toBe(false);
});

test("divergent target reorders conflict while one-sided reorders merge", () => {
  const [a, b, c] = ["a", "b", "c"].map(model => ({ provider: "openai", model }));
  const previous = { ...combos[0]!, targets: [a!, b!, c!] };
  const local = { ...previous, targets: [b!, a!, c!] };
  const remote = { ...previous, targets: [a!, c!, b!] };
  expect(mergeComboDraft(previous, local, remote).conflicts).toContain("targets order");
  const localOnly = mergeComboDraft(previous, local, previous);
  expect(localOnly.conflicts).toEqual([]);
  expect(localOnly.merged.targets.map(t => t.model)).toEqual(["b", "a", "c"]);
  const remoteOnly = mergeComboDraft(previous, previous, remote);
  expect(remoteOnly.conflicts).toEqual([]);
  expect(remoteOnly.merged.targets.map(t => t.model)).toEqual(["a", "c", "b"]);
});

test("remote speed edits and target removal merge over a local speed-tier reorder", () => {
  const saved: ComboItem = { ...combos[0]!, targets: [{ ...combos[0]!.targets[0]!, speedTiers: ["fast", "ultrafast"] }] };
  const reordered: ComboItem = { ...saved, targets: [{ ...saved.targets[0]!, speedTiers: ["ultrafast", "fast"] }] };
  expect(draftEquals(saved, reordered)).toBe(true);

  const updated: ComboItem = { ...saved, targets: [{ ...saved.targets[0]!, speedTiers: ["fast"] }] };
  expect(mergeComboDraft(saved, reordered, updated)).toEqual({ merged: updated, conflicts: [] });

  const removed: ComboItem = { ...saved, targets: [] };
  expect(mergeComboDraft(saved, reordered, removed)).toEqual({ merged: removed, conflicts: [] });
  expect(reordered.targets[0]!.speedTiers).toEqual(["ultrafast", "fast"]);
});

test("reconciliation preserves multiple unsaved blank target rows in place", () => {
  const configured = { provider: "openai", model: "a", clientKey: "saved" };
  const blank1 = { provider: "", model: "", clientKey: "new-1" };
  const blank2 = { provider: "", model: "", clientKey: "new-2" };
  const previous = { ...combos[0]!, targets: [configured] };
  const draft = { ...previous, targets: [configured, blank1, blank2] };
  const result = mergeComboDraft(previous, draft, { ...previous, displayName: "Remote" });
  expect(result.conflicts).toEqual([]);
  expect(result.merged.targets).toEqual([configured, blank1, blank2]);
});

test("order conflict blocks save and saved values resolve the target order", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const [a, b, c] = ["a", "b", "c"].map(model => ({ provider: "openai", model, clientKey: model }));
  const loaded = { ...combos[0]!, targets: [a!, b!, c!] };
  const render = (item: ComboItem) => root.render(<LanguageProvider><ComboWorkspace
    combos={[item]} providerQuotaStates={{ openai: "available" }} providers={[{ name: "openai" }]}
    models={["a", "b", "c"].map(id => ({ provider: "openai", id }))} loading={false} onRefresh={() => {}}
    onSave={async () => ({ ok: true })} onRemove={async () => ({ ok: true })}
    onAdd={() => {}} adding={false} onCloseAdd={() => {}} onCreated={() => {}} />
  </LanguageProvider>);
  try {
    await act(async () => { render(loaded); });
    await act(async () => { railButton(container, "combo/alpha").click(); });
    await act(async () => { container.querySelectorAll<HTMLButtonElement>('[aria-label^="Move down"]')[0]!.click(); });
    await act(async () => { render({ ...loaded, targets: [a!, c!, b!] }); });
    await flushTimers();
    expect(container.textContent).toContain("Target order");
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
    const useSaved = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Use saved values")!;
    await act(async () => { useSaved.click(); });
    expect(container.textContent).not.toContain("Target order");
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("taking the saved target order keeps added targets and unrelated target edits", () => {
  const [a, b, c] = ["a", "b", "c"].map(model => ({ provider: "openai", model, clientKey: model }));
  const d = { provider: "openai", model: "d", clientKey: "d" };
  const previous = { ...combos[0]!, targets: [a!, b!, c!] };
  const local = { ...previous, targets: [b!, a!, { ...c!, metered: true }, d] };
  const remote = { ...previous, targets: [a!, c!, b!] };
  const result = mergeComboDraft(previous, local, remote);
  expect(result.conflicts).toEqual(["targets order"]);
  const resolved = applySavedTargetOrder(result.merged.targets, remote.targets);
  expect(resolved.map(t => t.model)).toEqual(["a", "c", "b", "d"]);
  expect(resolved.find(t => t.model === "c")!.metered).toBe(true);
});

test("taking the saved target order keeps every row when the draft duplicates a saved target", () => {
  const [a, b, c] = ["a", "b", "c"].map(model => ({ provider: "openai", model, clientKey: model }));
  const duplicate = { provider: "openai", model: "a", clientKey: "a-copy" };
  const saved = [a!, c!, b!];
  const resolved = applySavedTargetOrder([a!, c!, duplicate], saved);
  expect(resolved).toHaveLength(3);
  expect(resolved.every(Boolean)).toBe(true);
  expect(resolved.map(t => t.clientKey)).toEqual(["a", "a-copy", "c"]);
  const item = { ...combos[0]!, targets: saved };
  expect(() => draftEquals({ ...item, targets: resolved }, item)).not.toThrow();
});

test("using the saved order after a conflict keeps a local target edit", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const [a, b, c] = ["a", "b", "c"].map(model => ({ provider: "openai", model, clientKey: model }));
  const loaded = { ...combos[0]!, targets: [a!, b!, c!] };
  const render = (item: ComboItem) => root.render(<LanguageProvider><ComboWorkspace
    combos={[item]} providerQuotaStates={{ openai: "available" }} providers={[{ name: "openai" }]}
    models={["a", "b", "c"].map(id => ({ provider: "openai", id }))} loading={false} onRefresh={() => {}}
    onSave={async () => ({ ok: true })} onRemove={async () => ({ ok: true })}
    onAdd={() => {}} adding={false} onCloseAdd={() => {}} onCreated={() => {}} />
  </LanguageProvider>);
  const paidSwitches = () => [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
    .filter(button => button.textContent?.includes("Paid API target"));
  try {
    await act(async () => { render(loaded); });
    await act(async () => { railButton(container, "combo/alpha").click(); });
    await act(async () => { container.querySelectorAll<HTMLButtonElement>('[aria-label^="Move down"]')[0]!.click(); });
    await act(async () => { paidSwitches()[2]!.click(); });
    await act(async () => { render({ ...loaded, targets: [a!, c!, b!] }); });
    await flushTimers();
    expect(container.textContent).toContain("Target order");
    const useSaved = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Use saved values")!;
    await act(async () => { useSaved.click(); });
    expect(container.textContent).not.toContain("Target order");
    expect(paidSwitches().map(button => button.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(false);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("save adopts the server combo when refresh does not arrive", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const loaded = { ...combos[0]!, allowMeteredTargets: true };
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<LanguageProvider><ComboWorkspace
      combos={[loaded]} providerQuotaStates={{ openai: "available" }} providers={[{ name: "openai" }]}
      models={[{ provider: "openai", id: "gpt-5" }]} loading={false} onRefresh={() => {}}
      onSave={async (item) => ({ ok: true, item: { ...item, allowMeteredTargets: undefined } })}
      onRemove={async () => ({ ok: true })} onAdd={() => {}} adding={false} onCloseAdd={() => {}} onCreated={() => {}} />
    </LanguageProvider>); });
    await act(async () => { railButton(container, "combo/alpha").click(); });
    await act(async () => { setInputValue(container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!, "saved"); });
    await act(async () => { container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.click(); });
    await flushTimers();
    const paidSwitch = [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
      .find(button => button.textContent?.includes("Allow paid"));
    expect(paidSwitch?.getAttribute("aria-checked") ?? "false").toBe("false");
    expect(container.querySelector<HTMLInputElement>("#cwi-edit-display-name")!.value).toBe("saved");
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")!.disabled).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("advanced combo controls validate the draft, save all policies and clear stored overrides", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const providers = [{ name: "openai" }];
  const models = [{ provider: "openai", id: "gpt-5" }];
  const writes: ReturnType<typeof toPutBody>[] = [];
  const click = (selector: string) => act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
  const input = (selector: string, value: string) => act(async () => {
    setInputValue(container.querySelector<HTMLInputElement>(selector)!, value);
  });
  const toggle = (index: number) => act(async () => {
    container.querySelectorAll<HTMLButtonElement>(".cwi-policies [role=switch]")[index]!.click();
  });
  try {
    await act(async () => root.render(<LanguageProvider>
      <AddComboModal existingIds={[]} existingAliases={[]} providerMap={{ openai: {} }}
        providerQuotaStates={{}} providers={providers} models={models}
        initialDraft={combos[0]} onClose={() => {}} onSubmit={async item => {
          writes.push(toPutBody(item, { stored: null }));
          return { ok: true };
        }} />
    </LanguageProvider>));
    expect(container.querySelector(".cwi-policies")?.hasAttribute("open")).toBe(false);
    await click(".cwi-policies summary");
    expect(container.querySelector("#cwi-new-jev-effort")).toBeNull();
    expect(selectTrigger(container, "#cwi-new-window").disabled).toBe(true);
    await chooseOption(selectTrigger(container, "#cwi-new-capability"), "union");
    await chooseOption(selectTrigger(container, "#cwi-new-window"), "max");
    await toggle(0);
    await input("#cwi-new-reprobe", "999");
    await click(".cwi-modal-actions .btn-primary");
    expect(writes).toHaveLength(0);
    expect(container.querySelector("#cwi-new-reprobe-error")?.textContent).toContain("1000");
    await input("#cwi-new-reprobe", "1500");
    await toggle(0);
    await toggle(0);
    expect(container.querySelector<HTMLInputElement>("#cwi-new-reprobe")?.value).toBe("1500");
    const strategy = (name: string) => act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(row => row.textContent === name)!.click();
    });
    await strategy("JEV");
    await chooseOption(selectTrigger(container, "#cwi-new-jev-effort"), "client");
    await toggle(1);
    await toggle(2);
    await input("#cwi-new-moderate", "70");
    await click(".cwi-modal-actions .btn-primary");
    expect(writes).toHaveLength(0);
    expect(container.querySelector("#cwi-new-tiers-error")?.textContent).toContain("higher");
    await input("#cwi-new-moderate", "45.5");
    await strategy("Failover");
    expect(container.querySelector("#cwi-new-moderate")).toBeNull();
    await strategy("JEV");
    await click(".cwi-modal-actions .btn-primary");
    expect(writes[0]?.combo).toMatchObject({
      capabilityPolicy: "union", contextWindowPolicy: "max", cooldownReprobe: { enabled: true, intervalMs: 1500 },
      decisionQuotaSignals: true, decisionQuotaTiers: { moderate: 45.5 }, jevSubscriptionFallback: true, jevEffortMode: "client",
    });
    const saved = parseComboList({ combos: [{ id: "alpha", ...writes[0]!.combo }] });
    await act(async () => root.render(<LanguageProvider>
      <ComboWorkspace combos={saved} providerQuotaStates={{}} providers={providers} models={models}
        onRefresh={() => {}} onAdd={() => {}} adding={false} onCloseAdd={() => {}} onCreated={() => {}}
        onRemove={async () => ({ ok: true })} onSave={async (item, _isCreate, _renameFrom, stored) => {
          writes.push(toPutBody(item, { stored }));
          return { ok: true };
        }} />
    </LanguageProvider>));
    await act(async () => { railButton(container, "combo/alpha").click(); });
    await flushTimers();
    await click(".cwi-policies summary");
    expect(container.querySelector<HTMLInputElement>("#cwi-edit-moderate")?.value).toBe("45.5");
    await toggle(0);
    await toggle(0);
    expect(container.querySelector<HTMLInputElement>("#cwi-edit-reprobe")?.value).toBe("1500");
    expect(container.querySelector<HTMLButtonElement>("#cwi-edit-save")?.disabled).toBe(true);
    await chooseOption(selectTrigger(container, "#cwi-edit-window"), "min");
    await chooseOption(selectTrigger(container, "#cwi-edit-jev-effort"), "decide");
    await toggle(0);
    await toggle(1);
    await toggle(2);
    await click(".cwi-policy-tiers button");
    await click("#cwi-edit-save");
    expect(writes[1]?.combo).toMatchObject({
      contextWindowPolicy: "min", cooldownReprobe: { enabled: false }, decisionQuotaSignals: false,
      decisionQuotaTiers: null, jevSubscriptionFallback: false, jevEffortMode: "decide",
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
