import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act, StrictMode, useEffect, useReducer } from "react";
import type { Root } from "react-dom/client";
import {
  addCodexAccountUiReducer,
  initialAddCodexAccountUiState,
} from "../src/components/add-codex-account-reducer";
import { useAddCodexAccountOAuth } from "../src/components/use-add-codex-account-oauth";
import { LanguageProvider } from "../src/i18n/provider";
import type { CodexAccountMutationCompletion } from "../src/codex-account-mutation";

/**
 * StrictMode reauth latch + login-status single-flight / abort contracts for
 * useAddCodexAccountOAuth (PR #475 blockers).
 */

let dom: DomHarness;
let host: HTMLElement;
let root: Root | null = null;

type FetchCall = {
  path: string;
  method: string;
  signal?: AbortSignal | null;
};

let calls: FetchCall[] = [];
let statusHolders: Array<{ resolve: (value: Response) => void }> = [];
let loginCount = 0;

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "en-US", saveGlobals: ["fetch"], createHost: true });
  host = dom.host;
  calls = [];
  statusHolders = [];
  loginCount = 0;
  dom.setFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        const method = init?.method ?? "GET";
        calls.push({ path: `${url.pathname}${url.search}`, method, signal: init?.signal ?? null });
  
        if (url.pathname === "/api/codex-auth/login" && method === "POST") {
          loginCount += 1;
          return Response.json({
            url: "https://auth.example/login",
            flowId: `flow-${loginCount}`,
          });
        }
        if (url.pathname === "/api/codex-auth/login/cancel") {
          return Response.json({ ok: true });
        }
        if (url.pathname === "/api/codex-auth/login-status") {
          return await new Promise<Response>((resolve) => {
            statusHolders.push({ resolve });
          });
        }
        return Response.json({});
      }) as typeof fetch);
});

afterEach(async () => {
  try {
    for (const holder of statusHolders.splice(0)) {
      holder.resolve(Response.json({ status: "pending" }));
    }
    await dom.unmount(root);
    root = null;
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  } finally {
    await dom.teardown();
  }
});

function Probe({
  reauthAccountId,
  onAdded = () => {},
}: {
  reauthAccountId: string;
  onAdded?: (completion: CodexAccountMutationCompletion) => void;
}) {
  const [ui, dispatch] = useReducer(
    addCodexAccountUiReducer,
    reauthAccountId,
    initialAddCodexAccountUiState,
  );
  const oauth = useAddCodexAccountOAuth({
    apiBase: "",
    reauthAccountId,
    ui,
    dispatch,
    t: ((key: string) => key) as never,
  });
  useEffect(() => oauth.bindCallbacks(onAdded, () => {}), [oauth.bindCallbacks, onAdded]);
  return <div data-testid="oauth-probe" data-step={ui.step} />;
}

async function mountProbe(
  strict: boolean,
  onAdded?: (completion: CodexAccountMutationCompletion) => void,
) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    const tree = <LanguageProvider><Probe reauthAccountId="acct-1" onAdded={onAdded} /></LanguageProvider>;
    root.render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
}

test("StrictMode remount clears the reauth latch and starts OAuth again", async () => {
  await mountProbe(true);
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });

  const loginPosts = calls.filter((c) => c.path === "/api/codex-auth/login" && c.method === "POST");
  // Dev StrictMode: setup → cleanup (clears startedReauthRef) → setup again.
  expect(loginPosts.length).toBeGreaterThanOrEqual(2);
  expect(loginCount).toBeGreaterThanOrEqual(2);
});

test("slow login-status polls stay single-flight and abort on unmount", async () => {
  await mountProbe(false);
  await act(async () => { await new Promise((r) => setTimeout(r, 40)); });

  // Wait past two interval ticks while the first status response is still held.
  await act(async () => { await new Promise((r) => setTimeout(r, 4500)); });

  const statusCalls = calls.filter((c) => c.path.includes("/api/codex-auth/login-status"));
  expect(statusCalls.length).toBe(1);
  expect(statusHolders.length).toBe(1);

  const inFlightSignal = statusCalls[0]?.signal;
  expect(inFlightSignal).toBeTruthy();

  if (root) {
    const current = root;
    await act(async () => { current.unmount(); });
    root = null;
  }

  expect(inFlightSignal!.aborted).toBe(true);

  // A late tick must not open a second in-flight poll after cleanup.
  await act(async () => { await new Promise((r) => setTimeout(r, 2500)); });
  const statusAfter = calls.filter((c) => c.path.includes("/api/codex-auth/login-status"));
  expect(statusAfter.length).toBe(1);
}, { timeout: 20_000 });

test("completed login forwards only the public catalog completion flag", async () => {
  let completion: CodexAccountMutationCompletion | null = null;
  await mountProbe(false, value => { completion = value; });
  await act(async () => { await new Promise((r) => setTimeout(r, 2100)); });
  expect(statusHolders.length).toBe(1);

  await act(async () => {
    statusHolders.shift()!.resolve(Response.json({
      status: "done",
      catalogRefreshPending: true,
      privateDetail: "private-account-detail",
    }));
    await new Promise((r) => setTimeout(r, 40));
  });

  expect(completion).toEqual({ catalogRefreshPending: true });
  expect(JSON.stringify(completion)).not.toContain("private-account-detail");
}, { timeout: 10_000 });
