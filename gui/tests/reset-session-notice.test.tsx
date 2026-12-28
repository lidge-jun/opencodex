/**
 * The notice every reset dialog shows when its sign-in cannot spend (#10205): which state renders
 * which way out, and that pairing on the page re-enables the button without a reload.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { captureApiTarget, configureApiTargets, hasApiSession, resetApiAuthFetchForTests } from "../src/api";
import { standaloneApiTargets, targetsFromMachineStatus } from "../src/api-targets";
import type { CodexAccountEntry } from "../src/components/codex-account-pool-types";
import { AnthropicResetGrantModal } from "../src/components/provider-workspace/AnthropicResetGrants";
import { GrokResetCouponModal } from "../src/components/provider-workspace/GrokResetCoupons";
import { ResetSessionNotice } from "../src/components/reset-session-notice";
import { useCodexResetCreditPopup } from "../src/components/use-codex-reset-credit-popup";
import { useAnthropicResetGrants } from "../src/hooks/useAnthropicResetGrants";
import { useGrokResetCoupons } from "../src/hooks/useGrokResetCoupons";
import { LanguageProvider } from "../src/i18n/provider";
import { resetSessionCopy } from "../src/i18n/reset-session-copy";
import { useT } from "../src/i18n/shared";
import { parseResetSessionPairing, sshForwardCommand, type ResetSessionPairing } from "../src/reset-session-pairing";

const ORIGIN = "http://127.0.0.1:10100";
const CODE = "ocx_pair_" + "c".repeat(43);
const RECEIPT = "uai1_" + "a".repeat(64);
const keys = ["window", "document", "navigator", "sessionStorage", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previous: Record<(typeof keys)[number], unknown>;
let win: Window;
let host: HTMLElement;
let root: Root | undefined;
let paired: boolean;
let posts: string[];
let receipt: string;
/** The server that spends the resets: this proxy, or the hub of a connected client. */
let server: string;

const bootstrap = () => '<meta name="opencodex-session-token" content="ocx_session_fixture">'
  + '<meta name="opencodex-session-csrf" content="fixture-csrf">'
  + '<meta name="opencodex-session-origin" content="' + ORIGIN + '"><meta name="opencodex-session-server-origin" content="' + server + '">';

const reply = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input instanceof Request ? input.url : input), ORIGIN);
  if (init?.method === "POST") posts.push(url.origin === ORIGIN ? url.pathname : url.href);
  if (url.pathname.endsWith("/opencodex-session")) {
    paired = JSON.parse(String(init?.body)).grant === CODE;
    return paired ? new Response(bootstrap(), { headers: { "content-type": "text/html" } }) : new Response(null, { status: 401 });
  }
  const session = paired ? { sessionCanSpend: true } : { sessionCanSpend: false, sessionPairing: { state: "here", origin: ORIGIN } };
  if (url.pathname === "/api/grok/reset-coupons") {
    return Response.json({ ...session, tokens: [{ tokenId: "restok_a", validityStart: "2026-01-01T00:00:00Z", validityEnd: "2999-01-01T00:00:00Z" }] });
  }
  if (url.pathname === "/api/anthropic/reset-grants") {
    return Response.json({ ...session, eligible: true, atLimit: false, pendingOperation: null, journalAvailable: true, grants: [{ id: "grant-a", label: "Launch reset",
      resetsTotal: 1, resetsLeft: 1, startsAt: "2026-01-01T00:00:00Z", endsAt: "2999-01-01T00:00:00Z", clears: ["five_hour"], paused: false,
      usableNow: true, useRequiresLimit: false, percentUsed: { five_hour: 3 } }] });
  }
  if (url.pathname === "/api/codex-auth/reset-credits") {
    return Response.json({ ...session, available_count: 1, accountReceipt: receipt,
      credits: [{ id: "credit-a", granted_at: "2026-01-01T00:00:00Z", expires_at: null, status: "available" }] });
  }
  return Response.json({});
};

function open(url = ORIGIN + "/"): void {
  win = new Window({ url });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  const values = { window: win, document: win.document, navigator: win.navigator, sessionStorage: win.sessionStorage,
    localStorage: win.localStorage, fetch: reply, IS_REACT_ACT_ENVIRONMENT: true };
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: values[key] });
  Object.defineProperty(win, "fetch", { configurable: true, writable: true, value: reply });
  resetApiAuthFetchForTests();
  configureApiTargets(standaloneApiTargets(""));
  host = win.document.createElement("div") as unknown as HTMLElement;
  win.document.body.append(host as never);
}

beforeEach(() => {
  previous = Object.fromEntries(keys.map(key => [key, Reflect.get(globalThis, key)])) as typeof previous;
  paired = false;
  posts = [];
  receipt = RECEIPT;
  server = ORIGIN;
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  await win.happyDOM.close();
  resetApiAuthFetchForTests();
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: previous[key] });
});

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise<void>(resolve => { setTimeout(resolve, 0); }); });
}

async function render(node: ReactNode): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  root = createRoot(host);
  await act(async () => { root!.render(<LanguageProvider>{node}</LanguageProvider>); });
  await settle();
}

async function enterCode(code: string): Promise<void> {
  const input = host.querySelector("#connect-pairing-code") as HTMLInputElement;
  Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, code);
  await act(async () => { input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event); });
  await act(async () => { input.closest("form")!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
}

function Notice({ pairing, onPaired = () => {} }: { pairing?: ResetSessionPairing; onPaired?: () => void }) {
  return <ResetSessionNotice id="why" t={useT()} pairing={pairing} onPaired={onPaired} />;
}

const commands = () => [...host.querySelectorAll("code")].map(node => node.textContent);

describe("reset session notice", () => {
  test("on the loopback page it offers the code form for that exact origin", async () => {
    open();
    let reread = 0;
    await render(<Notice pairing={{ state: "here", origin: ORIGIN }} onPaired={() => { reread += 1; }} />);
    expect(host.querySelector("#why")?.textContent).toContain("cannot use resets");
    expect(commands()).toContain('ocx gui pair --origin "' + ORIGIN + '"');
    await enterCode("ocx_pair_" + "x".repeat(43));
    const refused = host.querySelector('[role="alert"]')?.textContent;
    expect(refused).toContain("OpenCodex rejected the code");
    expect(refused).not.toMatch(/hub|https/i);
    expect(host.querySelector("#why")?.textContent).toContain("expires after five minutes");
    expect(reread).toBe(0);
    await enterCode(CODE);
    expect(reread).toBe(1);
  });

  test("on a remote page it gives the tunnel, the address and the command, and no form", async () => {
    open("http://192.0.2.10:10100/");
    await render(<Notice pairing={{ state: "open", origin: ORIGIN }} />);
    expect(commands()).toEqual(["ssh -L 10100:127.0.0.1:10100 <server>", ORIGIN, 'ocx gui pair --origin "' + ORIGIN + '"']);
    expect(host.querySelector("form")).toBeNull();
  });

  test("the SSH host stays a placeholder, because the address in the browser may belong to a reverse proxy", async () => {
    open("https://ocx.example.test/");
    await render(<Notice pairing={{ state: "open", origin: ORIGIN }} />);
    expect(commands()[0]).toBe("ssh -L 10100:127.0.0.1:10100 <server>");
    expect(host.querySelector("ol")?.textContent).toContain("Replace <server> with the SSH address of that computer");
  });

  test("a proxy on ::1 gets a tunnel to ::1, quoted for zsh", async () => {
    open("http://192.0.2.10:10100/");
    await render(<Notice pairing={{ state: "open", origin: "http://[::1]:10100" }} />);
    expect(commands()[0]).toBe('ssh -L "10100:[::1]:10100" <server>');
  });

  test.each([["http://localhost", 80], ["http://localhost:80", 80], ["https://localhost", 443], ["https://localhost:443", 443]] as const)(
    "%s is forwarded on port %i", (origin, port) => {
      open("http://192.0.2.10:10100/");
      expect(sshForwardCommand(new URL(origin).origin)).toBe("ssh -L " + port + ":127.0.0.1:" + port + " <server>");
    });

  test("an address the reader is already on is never offered as the way out", async () => {
    open();
    await render(<Notice pairing={{ state: "open", origin: ORIGIN }} />);
    expect(commands()).toEqual([]);
    expect(host.querySelector("#why")?.textContent).toContain("no address where a browser can be paired");
  });

  test("a hub page that cannot be paired in place names its public origin without a tunnel", async () => {
    open("http://192.0.2.10:10100/");
    await render(<Notice pairing={{ state: "open", origin: "https://hub.example.test" }} />);
    expect(commands()).toEqual(["https://hub.example.test", 'ocx gui pair --origin "https://hub.example.test"']);
  });

  test.each([
    [{ state: "not-local", origin: ORIGIN }, "published container port"],
    [{ state: "unavailable" }, "no address where a browser can be paired"],
  ] as const)("%o explains the setup and offers no command that would fail", async (pairing, text) => {
    open();
    await render(<Notice pairing={pairing} />);
    expect(host.querySelector("#why")?.textContent).toContain(text);
    expect(commands()).toEqual([]);
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector("a")?.getAttribute("href")).toContain("/guides/web-dashboard/");
  });

  test("an older proxy that does not report pairing keeps the general guidance", async () => {
    open();
    await render(<Notice />);
    expect(host.querySelector("#why")?.textContent).toContain("ocx gui pair --origin");
    expect(host.querySelector("#why")?.textContent).toContain("Older versions cannot pair a browser");
  });

  test("only an exact http origin reaches the printed command", () => {
    open();
    for (const origin of [ORIGIN, "http://[::1]:10100", "https://hub-1.example.test", "https://my_hub.example.test"]) {
      expect(parseResetSessionPairing({ sessionPairing: { state: "here", origin } })).toEqual({ state: "here", origin });
    }
    for (const sessionPairing of [undefined, null, "here", { state: "later", origin: ORIGIN }, { state: "open" },
      { state: "open", origin: ORIGIN + '/";id;"' }, { state: "open", origin: "javascript:alert(1)" },
      { state: "open", origin: "http://a$(id).test" }, { state: "open", origin: "http://a`id`.test" }, { state: "open", origin: "http://a;id.test" }]) {
      expect(parseResetSessionPairing({ sessionPairing })).toBeUndefined();
    }
  });
});

const HUB = "https://hub.example.test";
function connect(managementTransport: "direct" | "relay"): void {
  server = HUB;
  configureApiTargets(targetsFromMachineStatus("", {
    mode: "client", connected: true, machineBase: ORIGIN, sharedServerOrigin: HUB,
    sharedBase: managementTransport === "direct" ? HUB : ORIGIN + "/api/machine/hub-relay", managementTransport,
    apiKeyId: "client-key", protocolVersion: 1, connectedAt: "2026-01-01T00:00:00Z", hubReachability: "online",
  }));
}

describe("a connected client whose hub session cannot spend", () => {
  test.each([
    ["direct", HUB + "/opencodex-session"],
    ["relay", "/api/machine/hub-relay/opencodex-session"],
  ] as const)("%s: pairs with the hub on this page instead of sending the reader back to it", async (transport, exchange) => {
    open();
    connect(transport);
    let reread = 0;
    await render(<Notice pairing={{ state: "here", origin: ORIGIN }} onPaired={() => { reread += 1; }} />);
    expect(host.querySelector("ol")).toBeNull();
    expect(host.textContent).not.toContain("ssh -L");
    expect(host.querySelector("#why")?.textContent).toContain("Pair this browser with the hub");
    expect(commands()).toEqual([HUB, 'ocx gui pair --origin "' + ORIGIN + '"']);
    await enterCode("ocx_pair_" + "x".repeat(43));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The Hub rejected the code");
    await enterCode(CODE);
    expect(reread).toBe(1);
    expect(hasApiSession("shared")).toBe(true);
    expect(posts).toEqual([exchange, exchange]);
  });

  test("a hub that must be paired on its public address gets no tunnel and names the hub", async () => {
    open();
    connect("direct");
    await render(<Notice pairing={{ state: "open", origin: "http://localhost:10100" }} />);
    expect(commands()).toEqual(["http://localhost:10100", 'ocx gui pair --origin "http://localhost:10100"']);
    expect(host.textContent).toContain("Run this command on the hub");
  });

  test("a dashboard hosted apart from its hub pairs in place too", async () => {
    open();
    server = HUB;
    configureApiTargets(standaloneApiTargets(HUB));
    await render(<Notice pairing={{ state: "here", origin: ORIGIN }} />);
    expect(host.querySelector("ol")).toBeNull();
    await enterCode(CODE);
    expect(hasApiSession("shared")).toBe(true);
    expect(posts).toEqual([HUB + "/opencodex-session"]);
  });
});

test("every locale says to replace the SSH placeholder", () => {
  open();
  for (const locale of ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"] as const) {
    expect(resetSessionCopy(locale)["resetSession.tunnel"], locale).toContain("<server>");
  }
});

const account = { id: "pool-a", email: "a@example.test", isMain: false, upstreamAccountKey: RECEIPT, quota: { resetCredits: 1, updatedAt: 1 } } as unknown as CodexAccountEntry;

function GrokDialog() {
  const controller = useGrokResetCoupons({ apiBase: "", accountIds: ["acct"], enabled: true });
  return <GrokResetCouponModal accountId="acct" accountLabel="acct" entry={controller.entries.acct} controller={controller} onClose={() => {}} />;
}
function ClaudeDialog() {
  const controller = useAnthropicResetGrants({ apiBase: "", accountIds: ["acct"], enabled: true });
  return <AnthropicResetGrantModal accountId="acct" accountLabel="acct" entry={controller.entries.acct} controller={controller} onClose={() => {}} />;
}
function CodexDialog({ capture }: { capture: ReturnType<typeof captureApiTarget> }) {
  const { openResetPopup, resetDialog } = useCodexResetCreditPopup("", capture, undefined, async () => true, () => {});
  return <><button type="button" id="open" onClick={() => { void openResetPopup(account); }}>open</button>{resetDialog}</>;
}

test.each([
  ["Claude", () => <ClaudeDialog />, "Use 1 reset"],
  ["Codex", () => <CodexDialog capture={captureApiTarget("shared")} />, "Review reset"],
  ["Grok", () => <GrokDialog />, "Use 1 coupon"],
] as const)("%s: the button is off with a described reason, and pairing in the dialog turns it on", async (_name, dialog, label) => {
  open();
  await render(dialog());
  const opener = host.querySelector<HTMLButtonElement>("#open");
  if (opener) { await act(async () => { opener.click(); }); await settle(); }
  const button = () => [...host.querySelectorAll<HTMLButtonElement>(".modal-card button")].find(node => node.textContent?.includes(label))!;
  expect(button().disabled).toBe(true);
  const reason = host.querySelector("#" + win.CSS.escape(button().getAttribute("aria-describedby")!));
  expect(reason?.textContent).toContain("cannot use resets");
  await enterCode(CODE);
  expect(host.querySelector("[data-reset-session-required]")).toBeNull();
  expect(button().disabled).toBe(false);
  expect(button().hasAttribute("aria-describedby")).toBe(false);
  expect(hasApiSession("shared"), "the notice closing did not roll the new session back").toBe(true);
  expect(posts, "pairing spends nothing").toEqual(["/opencodex-session"]);
});

test("Codex: an account that cannot be confirmed still says the sign-in cannot spend", async () => {
  open();
  receipt = "uai1_" + "b".repeat(64);
  await render(<CodexDialog capture={captureApiTarget("shared")} />);
  await act(async () => { host.querySelector<HTMLButtonElement>("#open")!.click(); });
  await settle();
  expect(host.querySelector("[data-reset-session-required]")).not.toBeNull();
  expect(host.textContent).toContain("could not confirm that these credits belong");
});
