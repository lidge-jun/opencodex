import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import ApiKeysWorkspace, {
  type ApiKeysWorkspaceProps,
} from "../src/components/apikeys-workspace/ApiKeysWorkspace";
import type { ApiKeyEntry } from "../src/pages/api-keys-utils";

const globals = ["document", "window", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;

const sampleKeys: ApiKeyEntry[] = [
  { id: "k1", name: "alpha", prefix: "ocx_data_aaaaaaaa...", createdAt: "2026-01-01T00:00:00.000Z",
    usage: { requests7d: 2, totalRequests: 5, lastUsedAt: "2026-07-30T00:00:00.000Z" } },
  { id: "k2", name: "beta", prefix: "ocx_data_bbbbbbbb...", createdAt: "2026-01-02T00:00:00.000Z",
    usage: { requests7d: 0, totalRequests: 0 } },
];

const endpoints = {
  baseUrl: "http://127.0.0.1:10100/v1",
  responses: "http://127.0.0.1:10100/v1/responses",
  chatCompletions: "http://127.0.0.1:10100/v1/chat/completions",
  messages: "http://127.0.0.1:10100/v1/messages",
  models: "http://127.0.0.1:10100/v1/models",
};

const FULL_SECRET = "ocx_FULL_SECRET_ONLY_ONCE";

beforeEach(() => {
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

async function mountWorkspace(
  props: Partial<ApiKeysWorkspaceProps> = {},
): Promise<{ root: Root; container: HTMLElement; rerender: (next: Partial<ApiKeysWorkspaceProps>) => Promise<void> }> {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);

  let latest: ApiKeysWorkspaceProps = {
    apiBase: "",
    keys: sampleKeys,
    keysLoading: false,
    keysLoadFailed: false,
    endpoints,
    claudeCodeEnabled: true,
    newName: "",
    creating: false,
    newKey: null,
    copied: false,
    filteredModels: [],
    modelsLoading: false,
    modelsLoadFailed: false,
    modelCount: 0,
    hasModelData: true,
    modelQuery: "",
    copiedModelId: null,
    modelTests: {},
    canTestModels: false,
    attributionSince: "2026-07-01T00:00:00.000Z",
    authMatrix: [
      { endpoint: "/v1/responses", bearer: "rejected", dedicated: "required", xApiKey: "rejected" },
    ],
    onNewNameChange: () => {},
    onCreate: () => {},
    onDismissNewKey: () => {},
    onCopyKey: () => {},
    onDelete: async () => true,
    onRename: async () => ({ ok: true }),
    onModelQueryChange: () => {},
    onRetryModels: () => {},
    onCopyModelId: () => {},
    onTestModel: () => {},
    sourceLabel: () => "proxy",
    protocolLabel: (p) => p,
    ...props,
  };

  function Harness({ value }: { value: ApiKeysWorkspaceProps }) {
    return (
      <LanguageProvider>
        <ApiKeysWorkspace {...value} />
      </LanguageProvider>
    );
  }

  let root!: Root;
  await act(async () => {
    root = createRoot(container);
    root.render(<Harness value={latest} />);
  });

  return {
    root,
    container,
    async rerender(next) {
      latest = { ...latest, ...next };
      await act(async () => {
        root.render(<Harness value={latest} />);
      });
    },
  };
}

/**
 * Retargeted from the workspace rail to the key table. The rail was replaced by a
 * pinned section strip plus a table in the Keys section; every behavioral contract
 * below is unchanged, only the elements that drive it moved. "Back" now returns to
 * the overview where the rail's Overview row used to.
 */
function overviewButton(container: HTMLElement): HTMLButtonElement {
  return [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(el => el.textContent?.includes("Back"))!;
}

function keyButton(container: HTMLElement, name: string): HTMLButtonElement {
  return [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
    .find(el => el.textContent === name)!;
}

test("incomplete usage qualifies key list and detail without asserting never used", async () => {
  const { root, container, rerender } = await mountWorkspace({
    usageMetadata: { usageIncomplete: true, usageIncompleteReason: "oversized_rows" },
  });
  try {
    expect(container.textContent).toContain("Some usage records could not be included");
    expect(container.textContent).toContain("No use in readable records");
    await act(async () => { keyButton(container, "beta").click(); });
    expect(container.textContent).toContain("Some usage records could not be included");
    expect(container.textContent).toContain("Requests in available history");
    expect(container.textContent).toContain("No use in readable records");
    await rerender({ attributionSince: undefined });
    expect(container.textContent).toContain("Some usage records could not be included");
    await rerender({ keys: [] });
    expect(container.textContent).toContain("Some usage records could not be included");
    await rerender({ usageMetadata: {} });
    expect(container.textContent).not.toContain("Some usage records could not be included");
  } finally { await act(async () => { root.unmount(); }); }
});

test("workspace overview navigation preserves pending secret and resets delete confirm", async () => {
  const { root, container } = await mountWorkspace({
    newKey: FULL_SECRET,
  });

  expect(container.textContent).toContain("Generate key");
  expect(container.textContent).toContain(FULL_SECRET);
  expect(container.querySelector("main")).toBeNull();
  expect(container.querySelector("section.apikeys-workspace-main")?.getAttribute("aria-label")).toBe("API key details");
  // The overview HAS a key table now. It asserted the opposite while the rail
  // owned key navigation; with the rail gone the table is that surface, so the
  // contract inverts rather than disappears.
  expect(container.querySelector(".awi-keylist-table")).not.toBeNull();

  await act(async () => { keyButton(container, "alpha").click(); });
  expect(container.textContent).toContain("Key details");
  expect(container.textContent).toContain("ocx_data_aaaaaaaa...");
  expect(container.textContent).not.toContain(FULL_SECRET);

  await act(async () => {
    [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Delete key"))!.click();
  });
  expect(container.textContent).toContain("Are you sure you want to delete this key?");

  await act(async () => { overviewButton(container).click(); });
  expect(container.textContent).toContain("Generate key");
  expect(container.textContent).toContain(FULL_SECRET);
  expect(container.textContent).not.toContain("Are you sure you want to delete this key?");

  await act(async () => { root.unmount(); });
});

test("workspace delete confirm calls onDelete and returns to overview", async () => {
  const deleted: string[] = [];
  const { root, container } = await mountWorkspace({
    onDelete: async (id) => { deleted.push(id); return true; },
  });

  await act(async () => { keyButton(container, "beta").click(); });
  await act(async () => {
    [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Delete key"))!.click();
  });
  // Confirm stays disabled briefly so a double-click cannot skip the confirm step.
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 350));
  });
  await act(async () => {
    [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Confirm")!.click();
  });

  expect(deleted).toEqual(["k2"]);
  expect(container.textContent).toContain("Generate key");
  expect(container.textContent).not.toContain("Key details");

  await act(async () => { root.unmount(); });
});

test("stale selected key falls back to overview when list refreshes without it", async () => {
  const { root, container, rerender } = await mountWorkspace();

  await act(async () => { keyButton(container, "alpha").click(); });
  expect(container.textContent).toContain("Key details");

  await rerender({ keys: [sampleKeys[1]!] });
  expect(container.textContent).toContain("Generate key");
  expect(container.textContent).not.toContain("Key details");

  await act(async () => { root.unmount(); });
});

test("a failed Disable alert stays with its key when the next one opens", async () => {
  const deleted: string[] = [];
  const { root, container, rerender } = await mountWorkspace({
    onUpdatePolicy: async () => ({ ok: false, kind: "failed" }),
    onDelete: async (id) => { deleted.push(id); return true; },
  });
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(el => el.textContent?.trim() === label)!;
  const failDisable = async () => {
    await act(async () => { button("Disable").click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not save the change. Try again.");
  };

  // The key leaves the list on a refresh.
  await act(async () => { keyButton(container, "alpha").click(); });
  await failDisable();
  await rerender({ keys: [sampleKeys[1]!] });
  await act(async () => { keyButton(container, "beta").click(); });
  expect(container.querySelector('[role="alert"]')).toBeNull();

  // The key is deleted.
  await rerender({ keys: sampleKeys });
  await failDisable();
  await act(async () => { button("Delete key").click(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  await act(async () => { button("Confirm").click(); });
  expect(deleted).toEqual(["k2"]);
  await act(async () => { keyButton(container, "alpha").click(); });
  expect(container.querySelector('[role="alert"]')).toBeNull();

  await act(async () => { root.unmount(); });
});

test("a failed rotation start alert stays with its key when the next one opens", async () => {
  const started: string[] = [];
  const { root, container } = await mountWorkspace({
    onRotationStart: async (id) => { started.push(id); return false; },
  });
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find(el => el.textContent?.trim() === label)!;

  await act(async () => { keyButton(container, "alpha").click(); });
  await act(async () => { button("Start rotation").click(); });
  expect(started).toEqual(["k1"]);
  expect(container.querySelector('[role="alert"]')?.textContent)
    .toBe("The rotation action did not complete. Refresh before retrying.");

  await act(async () => { overviewButton(container).click(); });
  await act(async () => { keyButton(container, "beta").click(); });
  expect(button("Start rotation")).toBeDefined();
  expect(container.querySelector('[role="alert"]')).toBeNull();

  await act(async () => { root.unmount(); });
});

test("capped API-key history qualifies total requests and attribution date in the rendered detail", async () => {
  const { root, container, rerender } = await mountWorkspace({ historyTruncated: true });
  await act(async () => { keyButton(container, "alpha").click(); });

  const labels = () => [...container.querySelectorAll("dt")].map(node => node.textContent);
  expect(labels()).toContain("Requests in available history");
  expect(labels()).toContain("Available attribution since");

  await rerender({ historyTruncated: false });
  expect(labels()).toContain("Total attributed requests");
  expect(labels()).toContain("Attribution available since");

  await act(async () => { root.unmount(); });
});
