import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { configureApiTargets, installApiAuthFetch, resetApiAuthFetchForTests } from "../src/api";
import { standaloneApiTargets } from "../src/api-targets";
import CodexCliUpdate from "../src/pages/codex-cli-update";

let dom: DomHarness;
let root: Root | undefined;
let requests: Array<{ url: string; method: string; body: unknown }>;

const PLAN_ID = "0123456789abcdef0123456789abcdef";
const plan = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1, package: "@openai/codex", channel: "latest", applicable: true, refusal: null, planId: PLAN_ID,
  provenance: "npm-global", managed: true, installedVersion: "0.160.0", versionEvidence: "package-json",
  location: "~/.npm-global/lib/node_modules/@openai/codex", targetVersion: "0.163.0", targetIntegrity: "sha512-x",
  session: { state: "none", matches: 0 }, installContentDigest: "d", command: ["npm", "install", "-g", "@openai/codex@0.163.0"], ...over,
});
const JOB_ID = "11111111-2222-3333-4444-555555555555";
const job = (over: Record<string, unknown> = {}) => ({
  jobId: JOB_ID, status: "queued", ownerState: "active", lifetimeUncertain: false, childState: "not_started",
  leaseState: "unknown", createdAt: "", updatedAt: "", planId: PLAN_ID, outcome: null, reason: null, cleanupErrors: [], ...over,
});

beforeEach(() => {
  dom = installDom({ url: "http://127.0.0.1:10100/#codex-set/cli", navigatorLanguage: "en-US", lang: "en", windowGlobals: ["HTMLElement"], saveGlobals: ["fetch"] });
  requests = [];
});
afterEach(async () => {
  await dom.teardown(root);
  root = undefined;
});

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;
function serve(route: Route) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return route(url, init);
  }) as typeof fetch;
}

async function mount(props: { connected?: boolean } = {}): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const { createRoot } = await import("react-dom/client");
  await act(async () => {
    root = createRoot(host);
    root.render(<LanguageProvider><CodexCliUpdate apiBase="http://127.0.0.1:10100" {...props} /></LanguageProvider>);
  });
  return host;
}
const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.includes(label));
const checkbox = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[type="checkbox"]');
async function click(element: HTMLElement | null | undefined) { await act(async () => { element!.click(); }); await settle(); }

test("nothing is read until Check, and a refused plan never offers Apply", async () => {
  serve(() => Response.json(plan({ applicable: false, refusal: "not_managed", planId: null, provenance: "version-manager", managed: false })));
  const host = await mount();
  expect(requests).toHaveLength(0);
  await click(button(host, "Check for update"));
  expect(requests.map(r => r.url)).toEqual(["http://127.0.0.1:10100/api/codex/cli-update/plan"]);
  expect(host.textContent).toContain("OpenCodex does not manage this installation");
  expect(host.textContent).toContain("A version manager");
  expect(button(host, "Update Codex CLI")).toBeUndefined();

  serve(() => Response.json(plan({
    applicable: false, planId: null, refusal: "blocked_active_session", command: null,
    session: { state: "active", matches: 2 },
  })));
  await click(button(host, "Check for update"));
  expect(host.textContent).toContain("Codex processes");
  expect(host.textContent).toContain("2 running");
  expect(host.textContent).toContain("quit the Codex desktop app");
  expect(host.textContent).not.toContain("using this installation");
  expect(button(host, "Update Codex CLI")).toBeUndefined();
  expect(requests.map(r => r.method)).toEqual(["GET", "GET"]);

  serve(() => Response.json(plan({
    applicable: false, planId: null, refusal: "blocked_active_session", command: null,
    session: { state: "active", matches: null },
  })));
  await click(button(host, "Check for update"));
  expect(host.textContent).toContain("quit the Codex desktop app");
  expect(host.textContent).not.toContain("1 running");
});

test("Apply stays disabled until the operator confirms, then posts the shown plan and polls to the result", async () => {
  let reads = 0;
  serve((url) => {
    if (url.endsWith("/plan")) return Response.json(plan());
    if (url.endsWith("/apply")) return Response.json({ job: job() }, { status: 202 });
    reads += 1;
    return Response.json(reads < 2 ? job({ status: "running", childState: "active_or_not_observed" })
      : job({ status: "applied", ownerState: "finished", outcome: "applied", reason: "verified_target" }));
  });
  const host = await mount();
  await click(button(host, "Check for update"));
  expect(host.textContent).toContain("0.163.0");
  const apply = button(host, "Update Codex CLI")!;
  expect(apply.disabled).toBe(true);
  await click(checkbox(host));
  expect(apply.disabled).toBe(false);
  await click(apply);
  const post = requests.find(r => r.method === "POST")!;
  expect(post.body).toMatchObject({ planId: PLAN_ID, confirmed: true });
  expect(typeof (post.body as { requestId: unknown }).requestId).toBe("string");
  await settle(1700);
  await settle(1700);
  expect(requests.filter(r => r.url.endsWith(`/jobs/${JOB_ID}`)).length).toBe(2);
  expect(host.textContent).toContain("Updated. The installed version was read back and matches.");
  expect(host.textContent).toContain("verified_target");
});

test("a new Check withdraws the confirmation and the old plan", async () => {
  serve(() => Response.json(plan()));
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  expect(checkbox(host)!.checked).toBe(true);
  await click(button(host, "Check for update"));
  expect(checkbox(host)!.checked).toBe(false);
  expect(button(host, "Update Codex CLI")!.disabled).toBe(true);
});

test("a dashboard without a paired local session is told how to pair or use the CLI", async () => {
  document.head.insertAdjacentHTML("beforeend", '<meta name="opencodex-runtime-role" content="standalone">');
  serve((url) => url.endsWith("/plan") ? Response.json(plan({ terminalApply: true }))
    : Response.json({ error: "local_dashboard_confirmation_required" }, { status: 403 }));
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  await click(button(host, "Update Codex CLI"));
  expect(host.textContent).toContain("Applying needs a paired browser on this computer");
  expect(host.textContent).toContain("enter the one-time code here");
  expect(host.querySelector("#connect-pairing-code")).not.toBeNull();
  expect(host.textContent).toContain(`Install command: ocx system codex-cli-update apply --plan-id ${PLAN_ID} --yes`);
  expect(host.textContent).not.toContain("--yeslocal_dashboard_confirmation_required");
  expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
});

test("the next confirmed CLI update uses the paired session and leaves the machine session alone", async () => {
  const origin = window.location.origin;
  const session = (name: string) => [
    ["token", "ocx_session_" + name], ["csrf", name + "-csrf"], ["origin", origin], ["server-origin", origin],
  ].map(([key, value]) => `<meta name="opencodex-session-${key}" content="${value}">`).join("");
  document.head.insertAdjacentHTML("beforeend", session("local") + '<meta name="opencodex-runtime-role" content="standalone">');
  const applied: string[] = [];
  const requestIds: string[] = [];
  const target = standaloneApiTargets(origin);
  resetApiAuthFetchForTests();
  configureApiTargets(target);
  const server = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), origin).pathname;
    const headers = new Headers(init?.headers);
    const token = headers.get("X-OpenCodex-API-Key") ?? "";
    if (path.endsWith("/plan")) return Response.json(plan());
    if (path.endsWith("/opencodex-session") && init?.method === "POST") {
      expect(token).toBe("");
      return new Response(session("paired"), { headers: { "Content-Type": "text/html" } });
    }
    if (path === "/api/machine/status") return new Response(token);
    if (path.endsWith("/apply")) {
      applied.push(token);
      requestIds.push(JSON.parse(String(init?.body)).requestId);
      if (token !== "ocx_session_paired") return Response.json({ error: "local_dashboard_confirmation_required" }, { status: 403 });
      expect(headers.get("X-OpenCodex-CSRF-Token")).toBe("paired-csrf");
      return Response.json({ job: job({ status: "applied", ownerState: "finished" }) }, { status: 202 });
    }
    return new Response(null, { status: 404 });
  };
  Object.defineProperty(window, "fetch", { value: server, writable: true, configurable: true });
  try {
    installApiAuthFetch();
    globalThis.fetch = window.fetch;
    const host = await mount();
    const pair = button(host, "One-time pairing code");
    expect(pair).toBeDefined();
    await click(pair);
    expect(host.querySelector("#connect-pairing-code")).not.toBeNull();
    expect(applied).toHaveLength(0);
    await click(pair);
    await click(button(host, "Check for update"));
    await click(checkbox(host));
    await click(button(host, "Update Codex CLI"));
    const input = host.querySelector<HTMLInputElement>("#connect-pairing-code")!;
    expect(document.activeElement).toBe(input);
    expect(host.textContent).not.toContain("--plan-id");
    const win = dom.window;
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "ocx_pair_" + "a".repeat(43));
    await act(async () => { input.dispatchEvent(new win.Event("input", { bubbles: true })); });
    await act(async () => { input.form!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(host.querySelector("#connect-pairing-code")).toBeNull();
    expect(host.textContent).toContain("Browser paired. No update has started.");
    expect(button(host, "Update Codex CLI")!.disabled).toBe(true);
    expect(applied).toEqual(["ocx_session_local"]);
    expect(checkbox(host)!.checked).toBe(false);
    await click(checkbox(host));
    await click(button(host, "Update Codex CLI"));
    expect(applied).toEqual(["ocx_session_local", "ocx_session_paired"]);
    expect(requestIds[1]).toBe(requestIds[0]);
    expect(await (await fetch(origin + "/api/machine/status")).text()).toBe("ocx_session_local");
    expect(host.textContent).toContain("Updated. The installed version was read back and matches.");
  } finally {
    resetApiAuthFetchForTests();
  }
});

test("a different browser origin cannot receive a local pairing code", async () => {
  const role = document.createElement("meta");
  role.name = "opencodex-runtime-role";
  role.content = "standalone";
  document.head.append(role);
  dom.window.happyDOM.setURL("http://localhost:10100/");
  const host = await mount();
  expect(button(host, "One-time pairing code")).toBeUndefined();
  for (const terminalApply of [false, true]) {
    serve(url => url.endsWith("/plan") ? Response.json(plan({ terminalApply }))
      : Response.json({ error: "local_dashboard_confirmation_required" }, { status: 403 }));
    await click(button(host, "Check for update"));
    await click(checkbox(host));
    await click(button(host, "Update Codex CLI"));
    expect(host.textContent).toContain("configured loopback IP");
    expect(host.textContent).not.toContain("enter the one-time code here");
    expect(host.querySelector("#connect-pairing-code")).toBeNull();
    expect(host.textContent?.includes("--plan-id")).toBe(terminalApply);
  }
});

test("a conflicting request is final: no resend, a new Check is needed", async () => {
  serve((url) => url.endsWith("/plan") ? Response.json(plan()) : Response.json({ error: "idempotency_conflict" }, { status: 409 }));
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  await click(button(host, "Update Codex CLI"));
  expect(host.textContent).toContain("Check again before updating");
  expect(button(host, "Update Codex CLI")!.disabled).toBe(true);
});

test("a busy job store may be retried with the same request id", async () => {
  let posts = 0;
  serve((url) => {
    if (url.endsWith("/plan")) return Response.json(plan());
    posts += 1;
    return posts === 1 ? Response.json({ error: "job_store_busy" }, { status: 503, headers: { "Retry-After": "1" } })
      : Response.json({ job: job({ status: "refused", ownerState: "finished", outcome: "refused", reason: "plan_changed" }) }, { status: 202 });
  });
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  await click(button(host, "Update Codex CLI"));
  expect(host.textContent).toContain("Try again");
  await click(button(host, "Try again"));
  const ids = requests.filter(r => r.method === "POST").map(r => (r.body as { requestId: string }).requestId);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]!);
  // A terminal 202 is shown without polling.
  expect(host.textContent).toContain("Refused before anything was installed.");
  expect(requests.some(r => r.url.includes("/jobs/"))).toBe(false);
});

test("a vanished job record stops polling and says the result is unknown", async () => {
  serve((url) => {
    if (url.endsWith("/plan")) return Response.json(plan());
    if (url.endsWith("/apply")) return Response.json({ job: job() }, { status: 202 });
    return Response.json({ error: "job_not_found" }, { status: 404 });
  });
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  await click(button(host, "Update Codex CLI"));
  await settle(1700);
  await settle(1700);
  expect(requests.filter(r => r.url.includes("/jobs/"))).toHaveLength(1);
  expect(host.textContent).toContain("The job record is gone");
  // A stopped poll must not strand the tab: Check is available again.
  expect(button(host, "Check for update")!.disabled).toBe(false);
});

test("a refusal the tab has no words for says the update could not start and shows the code", async () => {
  serve((url) => url.endsWith("/plan") ? Response.json(plan()) : Response.json({ error: "invalid_request" }, { status: 400 }));
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  await click(button(host, "Update Codex CLI"));
  expect(host.textContent).toContain("The update could not start.");
  expect(host.textContent).toContain("invalid_request");
  expect(host.textContent).not.toContain("no longer matches");
});

test("a connected dashboard shows where to run the update and reads nothing", async () => {
  serve(() => Response.json(plan()));
  const host = await mount({ connected: true });
  expect(host.textContent).toContain("Open the dashboard on that computer");
  expect(button(host, "Check for update")).toBeUndefined();
  expect(requests).toHaveLength(0);
});

test("a permission check that took too long invites another try only when nothing was installed", async () => {
  for (const [status, retry] of [["refused", true], ["not_applied", false], ["ambiguous", false]] as const) {
    serve((url) => url.endsWith("/plan") ? Response.json(plan())
      : Response.json({ job: job({ status, ownerState: "finished", outcome: status, reason: "permission_check_timeout" }) }, { status: 202 }));
    const host = await mount();
    await click(button(host, "Check for update"));
    await click(checkbox(host));
    await click(button(host, "Update Codex CLI"));
    expect(host.textContent).toContain("permission_check_timeout");
    expect(host.textContent?.includes("Try again when the PC is less busy.")).toBe(retry);
    await act(async () => { root!.unmount(); });
    root = undefined;
  }
});

test("an update that ends with one of these reasons says the same, and shows the command only where it helps", async () => {
  for (const [status, reason, shown, command] of [
    ["refused", "target_unresolved", "make sure that no update is running, close Codex", true],
    ["refused", "node_unsupported", "make sure that no update is running, close Codex", true],
    ["refused", "node_not_trusted", "Codex was not updated", false],
    ["refused", "target_unverified", "Do not install it by hand", false],
    ["refused", "blocked_active_session", "quit the Codex desktop app", false],
    ["refused", "blocked_process_state_unknown", "could not be checked", false],
    ["not_applied", "blocked_active_session", "quit the Codex desktop app", false],
    ["not_applied", "blocked_process_state_unknown", "could not be checked", false],
  ] as const) {
    serve((url) => url.endsWith("/plan") ? Response.json(plan())
      : Response.json({ job: job({ status, ownerState: "finished", outcome: status, reason }) }, { status: 202 }));
    const host = await mount();
    await click(button(host, "Check for update"));
    expect(host.textContent).toContain("npm install -g");
    await click(checkbox(host));
    await click(button(host, "Update Codex CLI"));
    expect(host.textContent).toContain(shown);
    expect(host.textContent?.includes("npm install -g")).toBe(command);
    if (reason === "blocked_active_session" || reason === "blocked_process_state_unknown") {
      expect(host.textContent).not.toContain("None running");
      expect(host.textContent).toContain(reason);
      expect(button(host, "Check for update")!.disabled).toBe(false);
    }
    await act(async () => { root!.unmount(); });
    root = undefined;
  }
});

test("a full list of updates says what to do", async () => {
  serve((url) => url.endsWith("/plan") ? Response.json(plan()) : Response.json({ error: "store_full" }, { status: 503 }));
  const host = await mount();
  await click(button(host, "Check for update"));
  await click(checkbox(host));
  await click(button(host, "Update Codex CLI"));
  for (const text of ["a day after they ended", "ocx doctor", "store_full"]) expect(host.textContent).toContain(text);
  expect(host.textContent).not.toContain("can't be used");
});

test("while an earlier update may still be open, no command is shown, whatever the check or the update says", async () => {
  for (const [applicable, refusal] of [[false, "node_unsupported"], [false, "target_unresolved"], [true, null]] as const) {
    serve((url) => url.endsWith("/plan") ? Response.json(plan({ applicable, refusal, command: null, openUpdate: true, ...(applicable ? {} : { planId: null }) }))
      : Response.json({ error: "store_full" }, { status: 503 }));
    const host = await mount();
    await click(button(host, "Check for update"));
    if (applicable) { await click(checkbox(host)); await click(button(host, "Update Codex CLI")); expect(host.textContent).toContain("store_full"); }
    expect(host.textContent).toContain("An earlier update may still be open");
    expect(host.textContent).toContain("ocx doctor");
    for (const text of ["npm install", "run the install command"]) expect(host.textContent).not.toContain(text);
    await act(async () => { root!.unmount(); });
    root = undefined;
  }
});

test("an old Node.js is named with the way to update by hand, and no update is offered", async () => {
  const path = "C:\\Program Files\\nodejs\\node.exe";
  serve(() => Response.json(plan({ applicable: false, refusal: "node_unsupported", planId: null, targetVersion: null,
    command: ["npm", "install", "-g", "@openai/codex@latest"], node: { version: "v22.14.0", path } })));
  const host = await mount();
  await click(button(host, "Check for update"));
  for (const text of ["v22.14.0", path, "npm install -g @openai/codex@latest", "too old for this update", "make sure that no update is running, close Codex"]) expect(host.textContent).toContain(text);
  expect(button(host, "Update Codex CLI")).toBeUndefined();
});

test("a Node.js that is not started and an entry that is not verified each say what to do", async () => {
  const path = "~\\nvm\\node.exe", command = ["npm", "install", "-g", "@openai/codex@latest"];
  for (const [refusal, extra, shown, hidden] of [
    ["node_not_trusted", { command: null, node: { version: null, path, refusedPath: "~" } }, [path, "another account", "only you and administrators can change"], "install command"],
    ["target_unverified", { command: null }, ["Do not install it by hand"], "npm install -g"],
    ["target_unresolved", { command }, ["network and proxy", "npm install -g", "make sure that no update is running, close Codex"], "npm registry."],
  ] as const) {
    serve(() => Response.json(plan({ applicable: false, refusal, planId: null, targetVersion: null, ...extra })));
    const host = await mount();
    await click(button(host, "Check for update"));
    for (const text of shown) expect(host.textContent).toContain(text);
    expect(host.textContent).not.toContain(hidden);
    expect(button(host, "Update Codex CLI")).toBeUndefined();
    await act(async () => { root!.unmount(); });
    root = undefined;
  }
});
