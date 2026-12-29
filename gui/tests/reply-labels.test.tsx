import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useLayoutEffect, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import { replyLabelLocales } from "../../src/combos/reply-label";
import { captureApiTarget, configureApiTargets } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import { ReplyLabelSetting } from "../src/components/route-board/ReplyLabelSetting";
import { loadLocaleCatalog } from "../src/i18n/loader";
import { LanguageProvider } from "../src/i18n/provider";
import { DICTS, LOCALES, useI18n, type Locale } from "../src/i18n/shared";
import { observeReplyLabels, replyLabelHub, updateReplyLabels, useReplyLabelLanguage } from "../src/reply-label-settings";
import { useRenderTargetCapture } from "../src/use-render-target-capture";

const globals = ["document", "window", "navigator", "localStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"];
let previous: (PropertyDescriptor | undefined)[];
let win: Window;
let root: Root | undefined;
let container: HTMLElement;

beforeEach(() => {
  previous = globals.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  win = new Window({ url: "http://localhost/#models/combos" });
  win.localStorage.setItem("ocx-lang", "en");
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value:
      key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win : key === "fetch" ? globalThis.fetch : Reflect.get(win, key) });
  }
  container = document.createElement("div");
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  configureApiTargets(standaloneApiTargets(""));
  await win.happyDOM.close();
  globals.forEach((key, i) => {
    if (previous[i]) Object.defineProperty(globalThis, key, previous[i]!);
    else Reflect.deleteProperty(globalThis, key);
  });
});
async function render(node: ReactNode) {
  const { createRoot } = await import("react-dom/client");
  await act(async () => { (root ??= createRoot(container)).render(<LanguageProvider>{node}</LanguageProvider>); });
}

// Relay discovery can move from one hub to another behind an unchanged address.
const RELAY = "/api/machine/hub-relay";
const hubs = { a: "http://hub-a.example", b: "http://hub-b.example" };
function relayTo(hub: keyof typeof hubs) {
  const base = standaloneApiTargets(RELAY);
  configureApiTargets({ ...base, connected: true, apiKeyId: "fixture-key", relayTargetCheck: "expected-target-v1",
    shared: { ...base.shared, baseUrl: RELAY, serverOrigin: hubs[hub], transport: "relay" } });
}

test("all dashboard locales have a matching label language, switch and state", () => {
  expect([...replyLabelLocales].sort()).toEqual(LOCALES.map(l => l.code).sort());
  for (const { code } of LOCALES) {
    expect(DICTS[code]["replyLabels.title"]).toBeTruthy();
    expect(DICTS[code]["replyLabels.active"]).toContain("{language}");
    expect(DICTS[code]["replyLabels.sync"]).toContain("{language}");
  }
});

test("rapid language choices are serialized per hub and publish only the last confirmed value", async () => {
  const first = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const seen: unknown[] = [];
  const [one, two] = ["http://a.example", "http://b.example"].map(base => captureApiTarget("shared", base)) as [ReturnType<typeof captureApiTarget>, ReturnType<typeof captureApiTarget>];
  const stop = observeReplyLabels((hub, result) => seen.push([hub, result]));
  globalThis.fetch = (async (_url: unknown, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    expect(Object.keys(body)).toEqual(["locale"]);
    calls.push(body.locale);
    return body.locale === "ja" ? first.promise : Response.json({ enabled: true, locale: body.locale });
  }) as typeof fetch;
  try {
    const a = updateReplyLabels(one, { locale: "ja" });
    const b = updateReplyLabels(one, { locale: "zh-TW" });
    await updateReplyLabels(two, { locale: "ko" });
    expect(calls).toEqual(["ja", "ko"]);
    first.resolve(Response.json({ enabled: true, locale: "ja" }));
    await Promise.all([a, b]);
    expect(calls).toEqual(["ja", "ko", "zh-TW"]);
    expect(seen).toEqual([[replyLabelHub(two), { enabled: true, locale: "ko" }], [replyLabelHub(one), { enabled: true, locale: "zh-TW" }]]);
  } finally {
    stop();
  }
});

test("a second browser can see and explicitly change the hub language without toggling the feature", async () => {
  const calls: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push(body);
    if (calls.length === 1) return Response.json({ enabled: true, locale: "zh" });
    if (calls.length === 2) return Response.json({ enabled: true, locale: "en" });
    if (calls.length === 3) return Response.json({ enabled: false, locale: "ja" }, { status: 409 });
    return Response.json({ error: "unavailable" }, { status: 503 });
  }) as typeof fetch;
  await render(<ReplyLabelSetting apiBase="http://hub" />);
  const click = async (selector: string) => {
    await act(async () => { container.querySelector<HTMLButtonElement>(selector)!.click(); });
  };
  expect(calls).toEqual([null]);
  expect(container.textContent).toContain("On · 中文");
  await click("button.btn");
  expect(calls[1]).toEqual({ locale: "en" });
  expect(container.textContent).toContain("On · English");
  await click("button[role=switch]");
  expect(calls[2]).toEqual({ enabled: false, expectedEnabled: true, locale: "en" });
  expect(container.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("false");
  expect(calls).toHaveLength(3);
  await click("button[role=switch]");
  expect(container.querySelector("[role=switch]")).toBeNull();
  expect(container.textContent).toContain(DICTS.en["replyLabels.unknown"]);
});

test("a change queued for one hub never reaches the hub that replaced it at the same address", async () => {
  const first = Promise.withResolvers<Response>();
  const calls: unknown[] = [];
  const seen: string[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.push([new Headers(init?.headers).get("x-opencodex-expected-target"), JSON.parse(String(init?.body)).locale]);
    return calls.length === 1 ? first.promise : Response.json({ enabled: true, locale: "ko" });
  }) as typeof fetch;
  const stop = observeReplyLabels(hub => seen.push(hub));
  try {
    relayTo("a");
    const target = captureApiTarget("shared", RELAY);
    const queued = [updateReplyLabels(target, { locale: "ja" }), updateReplyLabels(target, { locale: "fr" })];
    await Promise.resolve();
    relayTo("b");
    first.resolve(Response.json({ enabled: true, locale: "ja" }));
    await Promise.all(queued);
    expect(calls).toEqual([[hubs.a, "ja"]]);
    expect(seen).toEqual([]);
    const replacement = captureApiTarget("shared", RELAY);
    await updateReplyLabels(replacement, { locale: "ko" });
    expect(calls).toEqual([[hubs.a, "ja"], [hubs.b, "ko"]]);
    expect(seen).toEqual([replyLabelHub(replacement)]);
  } finally {
    stop();
  }
});

test("a language picked for one hub is not saved to its replacement when the catalog arrives", async () => {
  const calls: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const { locale } = JSON.parse(String(init?.body));
    calls.push([new Headers(init?.headers).get("x-opencodex-expected-target"), locale]);
    return Response.json({ enabled: true, locale });
  }) as typeof fetch;
  let select!: (next: Locale) => void;
  function Picker({ hub }: { hub: keyof typeof hubs }) {
    const { locale } = useI18n();
    const pick = useReplyLabelLanguage(useRenderTargetCapture(RELAY, hubs[hub]), true);
    useLayoutEffect(() => { select = pick; });
    return <output>{locale}</output>;
  }
  const settled = async (locale: Locale) => {
    // The provider displays a language once the shared catalog load settles.
    await act(async () => { await loadLocaleCatalog(locale); });
    expect(container.textContent).toBe(locale);
  };
  relayTo("a");
  await render(<Picker hub="a" />);
  await act(async () => { select("vi"); });
  await settled("vi");
  expect(calls).toEqual([[hubs.a, "vi"]]);
  // The dashboard still changes its own language. Neither hub is told.
  await act(async () => {
    select("tr");
    relayTo("b");
    root!.render(<LanguageProvider><Picker hub="b" /></LanguageProvider>);
  });
  await settled("tr");
  expect(calls).toEqual([[hubs.a, "vi"]]);
  await act(async () => { select("tr"); });
  expect(calls).toEqual([[hubs.a, "vi"], [hubs.b, "tr"]]);
});

test("an idle setting drops the previous hub's state and stays disabled until the new hub answers", async () => {
  const answer = Promise.withResolvers<Response>();
  const calls: (string | null)[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get("x-opencodex-expected-target"));
    return calls.length === 1 ? Response.json({ enabled: true, locale: "zh" }) : answer.promise;
  }) as typeof fetch;
  const control = () => container.querySelector<HTMLButtonElement>("[role=switch]")!;
  relayTo("a");
  await render(<ReplyLabelSetting apiBase={RELAY} targetKey={hubs.a} />);
  expect(container.textContent).toContain("On · 中文");
  expect(control().disabled).toBe(false);
  relayTo("b");
  await render(<ReplyLabelSetting apiBase={RELAY} targetKey={hubs.b} />);
  expect(calls).toEqual([hubs.a, hubs.b]);
  expect(container.textContent).not.toContain("中文");
  expect(control().getAttribute("aria-checked")).toBe("false");
  expect(control().disabled).toBe(true);
  await act(async () => { answer.resolve(Response.json({ enabled: true, locale: "ja" })); });
  expect(container.textContent).toContain("On · 日本語");
  expect(control().disabled).toBe(false);
});

test("a late choice from an earlier visit does not swallow the read that enables the setting", async () => {
  const answer = Promise.withResolvers<Response>();
  let reads = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    expect(init?.method).toBeUndefined();
    reads++;
    return answer.promise;
  }) as typeof fetch;
  relayTo("a");
  const earlier = captureApiTarget("shared", RELAY);
  relayTo("b");
  relayTo("a");
  await render(<ReplyLabelSetting apiBase={RELAY} targetKey={hubs.a} />);
  await act(async () => {
    const late = updateReplyLabels(earlier, { locale: "ja" });
    answer.resolve(Response.json({ enabled: true, locale: "zh" }));
    await late;
  });
  expect(reads).toBe(1);
  expect(container.textContent).toContain("On · 中文");
  expect(container.querySelector<HTMLButtonElement>("[role=switch]")!.disabled).toBe(false);
});
