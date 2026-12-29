import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { RemoteLinkPathControls } from "../src/pages/RemoteLinkPathControls";
import type { LinkRowWire } from "../src/remote-link-api";

const LINK_ID = "lnk_0123456789abcdef";
const HOME = "http://fixture";
const routeDocument = (routes: string[]): Response => Response.json({ linkId: LINK_ID, pin: "home", routes });

let win: Window;
let root: Root | null = null;
let previous: Record<string, unknown>;

const globals = ["window", "document", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;

const row = (routes: string[] = ["home", "relay"]): LinkRowWire => ({
  id: LINK_ID,
  alias: "home",
  direction: "hub-initiated",
  state: "connected",
  since: "now",
  reason: null,
  tunnelPort: 43110,
  routes: routes.map((name, index) => ({ name, eligibleAt: null, lastOutcome: null, ...(index === 0 ? {} : {}) })),
});

beforeEach(() => {
  previous = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)]));
  win = new Window({ url: "http://localhost/#remote" });
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: win },
    document: { configurable: true, value: win.document },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
});

afterEach(async () => {
  try {
    if (root) await act(async () => { root?.unmount(); });
  } finally {
    root = null;
    try { await win.happyDOM.close(); } finally {
      for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
    }
  }
});

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

async function settleUntil(done: () => boolean, limitMs = 1_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!done() && Date.now() < deadline) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  if (!done()) throw new Error("Timed out waiting for route editor state");
}

async function mount(fetchImpl: typeof fetch, rowValue: LinkRowWire = row(), onRoutesChanged?: () => void, routeRequestDeadlineMs?: number): Promise<HTMLDivElement> {
  globalThis.fetch = fetchImpl;
  const host = win.document.createElement("div");
  win.document.body.append(host);
  root = (await import("react-dom/client")).createRoot(host);
  await act(async () => {
    root?.render(<LanguageProvider><RemoteLinkPathControls
      apiBase={HOME}
      rows={[rowValue]}
      statusGeneration={0}
      getStatusGeneration={() => 0}
      getStatusStartedGeneration={() => 0}
      onRoutesChanged={onRoutesChanged}
      routeRequestDeadlineMs={routeRequestDeadlineMs}
    /></LanguageProvider>);
  });
  await flush();
  return host;
}

test("RemoteLinkPathControls ignores dialog toggles and clears superseded reads before a removal edit", async () => {
  let getCount = 0;
  let postCount = 0;
  let releaseSupersededRead!: () => void;
  const supersededRead = new Promise<Response>(resolve => { releaseSupersededRead = () => resolve(routeDocument(["home", "relay"])); });
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return routeDocument(["home"]);
    }
    getCount += 1;
    return getCount === 1 ? routeDocument(["home", "relay"]) : supersededRead;
  }) as typeof fetch);

  const details = host.querySelector("details")!;
  await act(async () => { (details.querySelector("summary") as HTMLElement).click(); });
  await flush();

  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  await flush();

  const dialog = host.querySelector("dialog")!;
  await act(async () => { dialog.dispatchEvent(new win.Event("toggle", { bubbles: true })); });
  await flush();
  expect(getCount).toBe(1);

  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Retry");
  expect(retryButton).toBeTruthy();
  await act(async () => { retryButton?.click(); });
  expect(getCount).toBe(2);

  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && !host.textContent?.includes("Loading SSH paths"));
  expect(postCount).toBe(1);
  expect(host.textContent).toContain("SSH paths saved.");
  expect(host.textContent).not.toContain("Loading SSH paths");

  await act(async () => { releaseSupersededRead(); });
  await flush();
  expect(host.textContent).not.toContain("relay");
});

test("RemoteLinkPathControls keeps the confirmed editor while an omitted-route refresh is pending", async () => {
  let getCount = 0;
  let releaseRefresh!: () => void;
  const refresh = new Promise<Response>(resolve => { releaseRefresh = () => resolve(routeDocument(["home", "relay"])); });
  const host = await mount((async () => {
    getCount += 1;
    return getCount === 1 ? routeDocument(["home", "relay"]) : refresh;
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const omittedRoutesRow = { ...row(), routes: undefined };
  await act(async () => {
    root?.render(<LanguageProvider><RemoteLinkPathControls
      apiBase={HOME}
      rows={[omittedRoutesRow]}
      statusGeneration={1}
      getStatusGeneration={() => 0}
      getStatusStartedGeneration={() => 1}
    /></LanguageProvider>);
  });
  await settleUntil(() => getCount === 2);
  const addInput = host.querySelector<HTMLInputElement>("input");
  expect(getCount).toBe(2);
  expect(host.textContent).toContain("relay");
  expect(addInput).toBeTruthy();
  expect(addInput?.disabled).toBe(false);
  await act(async () => { releaseRefresh(); });
  await settleUntil(() => host.querySelector<HTMLInputElement>("input")?.disabled === false);
  expect(host.querySelector<HTMLInputElement>("input")?.disabled).toBe(false);
});


test("RemoteLinkPathControls keeps the confirmed editor visible after a refused edit with omitted routes", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return Response.json({ error: { code: "link_retirement_pending", hint: "retry after retirement settles" } }, { status: 409 });
    }
    getCount += 1;
    return routeDocument(["home", "relay"]);
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("link_retirement_pending") === true);
  expect(host.textContent).toContain("link_retirement_pending");
  await act(async () => {
    root?.render(<LanguageProvider><RemoteLinkPathControls
      apiBase={HOME}
      rows={[{ ...row(), routes: undefined }]}
      statusGeneration={1}
      getStatusGeneration={() => 1}
      getStatusStartedGeneration={() => 1}
    /></LanguageProvider>);
  });
  await settleUntil(() => getCount >= 2);
  expect(host.textContent).toContain("relay");
  expect(host.querySelector("input")).toBeTruthy();
  expect(host.textContent).toContain("link_retirement_pending");
});


test("RemoteLinkPathControls reports a failed manual retry after a refused write", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return Response.json({ error: { code: "route_unproven", hint: "probe first" } }, { status: 409 });
    }
    getCount += 1;
    if (getCount === 1) return routeDocument(["home", "relay"]);
    throw new Error("retry unavailable");
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("route_unproven") === true);
  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Retry");
  expect(retryButton).toBeTruthy();
  await act(async () => { retryButton?.click(); });
  await settleUntil(() => getCount === 2 && host.textContent?.includes("SSH paths could not be read") === true);
  expect(host.textContent).toContain("SSH paths could not be read");
  expect(host.textContent).toContain("relay");
  expect(host.querySelector("input")).toBeTruthy();
});

test("RemoteLinkPathControls keeps editing available after a successful edit before status refresh", async () => {
  let postCount = 0;
  let refreshCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return routeDocument(["home"]);
    }
    return routeDocument(["home", "relay"]);
  }) as typeof fetch, row(), () => { refreshCount += 1; });
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && refreshCount === 1);
  expect(postCount).toBe(1);
  expect(refreshCount).toBe(1);
  expect(host.querySelector("input")?.hasAttribute("disabled")).toBe(false);
  expect(host.textContent).toContain("SSH paths saved.");
});

test("RemoteLinkPathControls verifies a single-route link after omitted-route status", async () => {
  let getCount = 0;
  let releaseRefresh!: () => void;
  const refresh = new Promise<Response>(resolve => { releaseRefresh = () => resolve(routeDocument(["home"])); });
  const host = await mount((async () => {
    getCount += 1;
    return getCount === 1 ? routeDocument(["home"]) : refresh;
  }) as typeof fetch, row(["home"]));
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  await act(async () => {
    root?.render(<LanguageProvider><RemoteLinkPathControls
      apiBase={HOME}
      rows={[{ ...row(["home"]), routes: undefined }]}
      statusGeneration={1}
      getStatusGeneration={() => 0}
      getStatusStartedGeneration={() => 1}
    /></LanguageProvider>);
  });
  await settleUntil(() => getCount === 2);
  expect(host.querySelector("input")?.hasAttribute("disabled")).toBe(false);
  await act(async () => { releaseRefresh(); });
  await settleUntil(() => host.querySelector("input")?.hasAttribute("disabled") === false);
  expect(host.querySelector("input")?.hasAttribute("disabled")).toBe(false);
});

test("RemoteLinkPathControls keeps the confirmed list through a failed manual retry", async () => {
  let getCount = 0;
  let rejectRetry!: (error: Error) => void;
  const manualRetry = new Promise<Response>((_, reject) => { rejectRetry = reject; });
  const host = await mount((async () => {
    getCount += 1;
    if (getCount === 1) return routeDocument(["home", "relay"]);
    if (getCount === 2) throw new Error("background unavailable");
    return manualRetry;
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  await act(async () => {
    root?.render(<LanguageProvider><RemoteLinkPathControls
      apiBase={HOME}
      rows={[{ ...row(), routes: undefined }]}
      statusGeneration={1}
      getStatusGeneration={() => 0}
      getStatusStartedGeneration={() => 1}
    /></LanguageProvider>);
  });
  await settleUntil(() => getCount === 2 && host.textContent?.includes("SSH paths could not be read") === true);
  expect(host.textContent).toContain("relay");
  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Retry");
  expect(retryButton).toBeTruthy();
  await act(async () => { retryButton?.click(); });
  expect(getCount).toBe(3);
  expect(host.textContent).toContain("relay");
  expect(host.querySelector("input")).toBeTruthy();
  await act(async () => { rejectRetry(new Error("manual unavailable")); });
  await settleUntil(() => host.textContent?.includes("SSH paths could not be read") === true && host.querySelector("input")?.hasAttribute("disabled") === false);
  expect(host.textContent).toContain("relay");
  expect(host.querySelector("input")).toBeTruthy();
});

test("RemoteLinkPathControls refreshes when status reports a different route list", async () => {
  let getCount = 0;
  let releaseRefresh!: () => void;
  const refresh = new Promise<Response>(resolve => { releaseRefresh = () => resolve(routeDocument(["home", "other"])); });
  const host = await mount((async () => {
    getCount += 1;
    return getCount === 1 ? routeDocument(["home", "relay"]) : refresh;
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  await act(async () => {
    root?.render(<LanguageProvider><RemoteLinkPathControls
      apiBase={HOME}
      rows={[row(["home", "other"])]}
      statusGeneration={1}
      getStatusGeneration={() => 0}
      getStatusStartedGeneration={() => 1}
    /></LanguageProvider>);
  });
  await settleUntil(() => getCount === 2);
  expect(host.textContent).toContain("relay");
  await act(async () => { releaseRefresh(); });
  await settleUntil(() => host.textContent?.includes("other") === true);
  expect(host.textContent).toContain("other");
  expect(host.textContent).not.toContain("relay");
});


test("RemoteLinkPathControls releases a stalled route read after its deadline", async () => {
  const host = await mount((async (input, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("deadline", "AbortError")), { once: true });
  })) as typeof fetch, row(), undefined, 20);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await settleUntil(() => host.textContent?.includes("SSH paths could not be read") === true);
  expect(host.textContent).toContain("SSH paths could not be read");
  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Retry");
  expect(retryButton?.disabled).toBe(false);
});

test("RemoteLinkPathControls reconciles after a timed-out route edit", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return new Promise<Response>((_, reject) => { init.signal?.addEventListener("abort", () => reject(new DOMException("deadline", "AbortError")), { once: true }); });
    }
    getCount += 1;
    return routeDocument(["home", "relay"]);
  }) as typeof fetch, row(), undefined, 20);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  const addInput = host.querySelector<HTMLInputElement>("input");
  expect(addInput).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(addInput, "draft-route");
    addInput!.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await flush();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && getCount >= 2 && !host.textContent?.includes("SSH paths could not be read"));
  expect(host.textContent).not.toContain("SSH paths could not be read");
  expect(host.textContent).toContain("outcome is unknown");
  expect(host.textContent).toContain("relay");
  expect(host.textContent).not.toContain("SSH paths saved.");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  expect(host.querySelector<HTMLInputElement>("input")?.value).toBe("draft-route");
  const removeAfterTimeout = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeAfterTimeout?.disabled).toBe(true);
});

test("RemoteLinkPathControls clears unknown outcome after a later retry confirms the edit", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return new Promise<Response>((_, reject) => { init.signal?.addEventListener("abort", () => reject(new DOMException("deadline", "AbortError")), { once: true }); });
    }
    getCount += 1;
    return routeDocument(getCount < 3 ? ["home", "relay"] : ["home"]);
  }) as typeof fetch, row(), undefined, 20);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("outcome is unknown") === true);
  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Retry");
  expect(retryButton).toBeTruthy();
  await act(async () => { retryButton?.click(); });
  await settleUntil(() => getCount >= 3 && host.textContent?.includes("SSH paths saved.") === true);
  expect(host.textContent).not.toContain("outcome is unknown");
  expect(host.textContent).toContain("SSH paths saved.");
});

test("RemoteLinkPathControls reconciles a route edit after a transport drop", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      throw new TypeError("connection lost after commit");
    }
    getCount += 1;
    return routeDocument(getCount === 1 ? ["home", "relay"] : ["home"]);
  }) as typeof fetch, row());
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && getCount >= 2 && host.textContent?.includes("SSH paths saved.") === true);
  expect(host.textContent).toContain("SSH paths saved.");
  expect(host.textContent).not.toContain("SSH paths could not be read");
  expect(host.querySelector("input")?.hasAttribute("disabled")).toBe(false);
});

test("RemoteLinkPathControls reconciles a committed edit with an unreadable success body", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return new Response(null, { status: 200 });
    }
    getCount += 1;
    return routeDocument(getCount === 1 ? ["home", "relay"] : ["home"]);
  }) as typeof fetch, row());
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && getCount >= 2 && host.textContent?.includes("SSH paths saved.") === true);
  expect(host.textContent).toContain("SSH paths saved.");
  expect(host.textContent).not.toContain("SSH paths could not be read");
  expect(host.textContent).not.toContain("outcome is unknown");
});

test("RemoteLinkPathControls keeps an unknown outcome after a retry that does not match", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return new Promise<Response>((_, reject) => { init.signal?.addEventListener("abort", () => reject(new DOMException("deadline", "AbortError")), { once: true }); });
    }
    getCount += 1;
    return routeDocument(["home", "relay"]);
  }) as typeof fetch, row(), undefined, 20);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("outcome is unknown") === true);
  const retryButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Retry");
  expect(retryButton).toBeTruthy();
  await act(async () => { retryButton?.click(); });
  await settleUntil(() => getCount >= 3 && host.textContent?.includes("outcome is unknown") === true);
  expect(host.textContent).not.toContain("SSH paths saved.");
  expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
});

test("RemoteLinkPathControls reconciles a gateway error without a structured server code", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return new Response("gateway unavailable", { status: 502, headers: { "content-type": "text/html" } });
    }
    getCount += 1;
    return routeDocument(getCount === 1 ? ["home", "relay"] : ["home"]);
  }) as typeof fetch, row());
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && getCount >= 2 && host.textContent?.includes("SSH paths saved.") === true);
  expect(host.textContent).toContain("SSH paths saved.");
  expect(host.textContent).not.toContain("SSH paths could not be read");
});

test("RemoteLinkPathControls offers a retry escape after an undelivered edit", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      throw new TypeError("Failed to fetch");
    }
    getCount += 1;
    return routeDocument(["home", "relay"]);
  }) as typeof fetch, row(), undefined, 20);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("outcome is unknown") === true);
  const unknownBanner = () => [...host.querySelectorAll<HTMLElement>('[role="status"]')].find(node => node.textContent?.includes("outcome is unknown"));
  expect(unknownBanner()?.querySelector("button")).toBeNull();
  await settleUntil(() => unknownBanner()?.querySelector("button") !== null);
  const retryButton = unknownBanner()?.querySelector<HTMLButtonElement>("button");
  expect(retryButton).toBeTruthy();
  await act(async () => { retryButton?.click(); });
  await settleUntil(() => getCount >= 3 && unknownBanner() === undefined && host.querySelector<HTMLInputElement>("input")?.disabled === false);
  expect(host.querySelector<HTMLInputElement>("input")?.disabled).toBe(false);
  const removeAfterRetry = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeAfterRetry?.disabled).toBe(false);
});

test("RemoteLinkPathControls treats flat 4xx responses as definite refusals", async () => {
  let getCount = 0;
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    getCount += 1;
    return routeDocument(["home", "relay"]);
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const removeButton = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(removeButton).toBeTruthy();
  await act(async () => { removeButton?.click(); });
  const dialog = host.querySelector("dialog")!;
  const confirmButton = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Remove");
  expect(confirmButton).toBeTruthy();
  await act(async () => { confirmButton?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("The SSH path change was not applied.") === true);
  expect(getCount).toBe(1);
  expect(host.textContent).not.toContain("outcome is unknown");
  expect(host.textContent).toContain("The SSH path change was not applied.");
});

test("RemoteLinkPathControls preserves a newer draft after an unknown add is confirmed", async () => {
  let getCount = 0;
  let postCount = 0;
  let releaseRead!: () => void;
  const delayedRead = new Promise<Response>(resolve => { releaseRead = () => resolve(routeDocument(["home", "relay", "new"])); });
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") { postCount += 1; throw new TypeError("Failed to fetch"); }
    getCount += 1;
    return getCount === 1 ? routeDocument(["home", "relay"]) : delayedRead;
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "new");
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => { submit.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("outcome is unknown") === true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "later");
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await act(async () => { releaseRead(); });
  await settleUntil(() => host.textContent?.includes("SSH paths saved.") === true);
  expect(host.querySelector<HTMLInputElement>("input")?.value).toBe("later");
});

test("RemoteLinkPathControls keeps the partial-save warning and stored routes", async () => {
  let postCount = 0;
  const host = await mount((async (input, init) => {
    if (init?.method === "POST") {
      postCount += 1;
      return Response.json({ error: { code: "routes_stored_reload_failed", hint: "restart required", linkId: LINK_ID, pin: "home", routes: ["home", "relay", "new"] } }, { status: 409 });
    }
    return routeDocument(["home", "relay"]);
  }) as typeof fetch);
  await act(async () => { (host.querySelector("summary") as HTMLElement).click(); });
  await flush();
  const input = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "new");
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector<HTMLButtonElement>('button[type="submit"]')?.click(); });
  await settleUntil(() => postCount === 1 && host.textContent?.includes("routes_stored_reload_failed") === true);
  expect(host.textContent).toContain("SSH paths saved.");
  expect(host.textContent).toContain("new");
  expect(host.querySelector<HTMLInputElement>("input")).toBeNull();
});
