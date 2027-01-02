import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { LanguageProvider } from "../src/i18n/provider";
import { hashBelongsToPage, readPageFromHash, resolveAppHashChange, type Page } from "../src/app-routing";
import { groupForPage } from "../src/nav-groups";
import Engine from "../src/pages/Engine";
import { resolveRecoveryHref } from "../src/pages/engine/runtime-types";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import { installDom, type DomHarness } from "./helpers/dom-harness";

let dom: DomHarness | null = null;

afterEach(async () => {
  clearClientResourceStoresForTests();
  if (dom) {
    await dom.teardown();
    dom = null;
  }
});

async function flushRender(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

function localRuntimeFixture(overrides: Record<string, unknown> = {}) {
  return {
    schema: "ocx.system-runtime/1",
    schemaVersion: 1,
    scope: "local",
    source: "proxy",
    observedAt: "2027-01-02T12:00:00.000Z",
    partial: false,
    sections: { engine: "ok", wasm: "ok", helpers: "ok", storage: "ok", update: "ok" },
    engine: {
      status: "ok",
      active: {
        engine: "ts",
        version: "0.9.5",
        buildSha: "a".repeat(40),
        startedAt: "2027-01-02T11:30:00.000Z",
        protocol: "ocx.mgmt/2",
        runtimeRole: "standalone",
      },
      selection: {
        status: "ok",
        requested: "rust",
        engine: "ts",
        blockers: [
          {
            kind: "version",
            id: "rust-engine",
            message: "Rust is unavailable in this version. The proxy uses TypeScript.",
          },
          {
            kind: "home",
            id: "home_lock_unsupported",
            message: "OpenCodex cannot lock this home. Engine changes are blocked.",
          },
        ],
      },
      homeLease: { state: "held", writerEpoch: 4, engineSwitchBlocked: null },
    },
    wasm: {
      status: "ok",
      enabled: true,
      loaded: true,
      backend: "wasm-wasi",
      abiVersion: 2,
      fallbackReason: null,
      manifest: {
        status: "present",
        buildVersion: "0.9.5",
        buildCommit: "b".repeat(40),
        sha256: "c".repeat(64),
        artifactAbi: 2,
      },
      responsibilities: {
        supported: ["protocol_sse", "quota_parse"],
        active: ["protocol_sse", "quota_parse"],
      },
    },
    helpers: {
      status: "ok",
      ownedProcesses: {
        status: "tracked",
        blocked: false,
        total: 5,
        acpCount: 2,
        sshCount: 1,
        cliCount: 2,
        unconfirmedCount: 0,
      },
      remoteLink: {
        status: "ok",
        role: "home",
        listenerState: "listening",
        totalLinks: 3,
        ocxChildCount: 2,
        fullChildCount: 1,
        connectedCount: 2,
        reconnectingCount: 1,
        failedCount: 0,
      },
    },
    storage: {
      status: "ok",
      stateManifestSchema: 1,
      manifestStatus: "ready",
      writtenBy: { version: "0.9.5", engine: "ts" },
      knownStoreCount: 120,
      recordedStoreCount: 118,
      formatVersions: {
        "usage-filter-index": 7,
        "usage-ledger": 1,
      },
    },
    update: {
      status: "ok",
      installer: "bun",
      channel: "latest",
      job: { status: "idle", targetVersion: null, updatedAt: null },
      rollback: { journalStatus: "known", phase: "probation", eligible: true, reason: "journal-phase" },
    },
    ...overrides,
  };
}

function featureSafetyFixture(overrides: Record<string, unknown> = {}) {
  return {
    file: { status: "ok", unknown: [] },
    env: { variable: "OCX_DISABLE_FEATURES", unknown: [] },
    features: [
      {
        id: "wasm-core",
        disabled: true,
        disabledBy: ["file"],
        restartRequired: true,
        takesEffect: "restart",
        summary: "Runs shared decisions in the WebAssembly core",
        whenDisabled: "The TypeScript implementation runs instead",
      },
      {
        id: "client-writers",
        disabled: false,
        disabledBy: [],
        restartRequired: false,
        takesEffect: "immediate",
        summary: "Writes OpenCodex settings",
        whenDisabled: "New writes are refused",
      },
    ],
    ...overrides,
  };
}

describe("#engine routing and navigation", () => {
  test("resolves #engine without disturbing existing routes", () => {
    expect(readPageFromHash("#engine")).toBe("engine");
    expect(hashBelongsToPage("engine", "engine")).toBe(true);
    expect(resolveAppHashChange("engine")).toEqual({ page: "engine", replaceTo: null });
    expect(groupForPage("engine")?.section).toBe("system");
    expect(resolveAppHashChange("dashboard")).toEqual({ page: "dashboard", replaceTo: null });
    expect(resolveAppHashChange("storage")).toEqual({ page: "storage", replaceTo: null });
    expect(resolveAppHashChange("remote")).toEqual({ page: "remote", replaceTo: null });
    expect(resolveAppHashChange("advanced")).toEqual({ page: "advanced", replaceTo: null });
  });
});

describe("Engine & runtime dashboard screen", () => {
  test("renders all 6 cards from local runtime and feature-safety payloads with locked blockers and actions", async () => {
    const clipboardWrites: string[] = [];
    const navigated: Page[] = [];
    const fetchMock = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/system/runtime")) {
        return new Response(JSON.stringify(localRuntimeFixture()), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/api/feature-safety")) {
        return new Response(JSON.stringify(featureSafetyFixture()), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    dom = installDom({
      lang: "en",
      fetch: fetchMock,
      mirrorWindowFetch: true,
      createHost: true,
    });
    Object.defineProperty(dom.window.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { clipboardWrites.push(text); } },
    });

    const { container } = await dom.mount(
      <LanguageProvider>
        <Engine apiBase="" navigate={page => { navigated.push(page); }} />
      </LanguageProvider>,
    );
    await flushRender();

    const text = container.textContent ?? "";
    expect(text).toContain("Bun TypeScript runtime (ts)");
    expect(text).toContain("Rust is unavailable in this version. The proxy uses TypeScript.");
    expect(text).toContain("OpenCodex cannot lock this home. Engine changes are blocked.");
    expect(text).toContain("wasm-wasi");
    expect(text).toContain("0.9.5 · bbbbbbbbbbbb");
    expect(text).toContain("2 active / 2 supported");
    expect(text).toContain("118 / 120");
    expect(text).toContain("v7");
    expect(text).toContain("v1");
    expect(text).toContain("Unknown");
    expect(text).toContain("wasm-core");
    expect(text).toContain("Restart required to apply switch change");

    const switchButton = Array.from(container.querySelectorAll("button"))
      .find(btn => btn.textContent?.includes("Switch engine (locked)"));
    expect(switchButton).toBeDefined();
    expect(switchButton?.disabled).toBe(true);

    const recoveryLink = container.querySelector<HTMLAnchorElement>('a[href="/recovery"]');
    expect(recoveryLink).not.toBeNull();

    const copyButton = Array.from(container.querySelectorAll("button"))
      .find(btn => btn.textContent?.includes("Copy diagnostics"));
    expect(copyButton).toBeDefined();
    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });
    expect(clipboardWrites.length).toBe(1);
    const copied = JSON.parse(clipboardWrites[0]!);
    expect(copied.schema).toBe("ocx.system-runtime/1");
    expect(copied.wasm.abiVersion).toBe(2);

    const remoteButton = Array.from(container.querySelectorAll("button"))
      .find(btn => btn.textContent?.includes("Open Remote Link"));
    const storageButton = Array.from(container.querySelectorAll("button"))
      .find(btn => btn.textContent?.includes("Open Storage"));
    await act(async () => {
      remoteButton?.click();
      storageButton?.click();
    });
    expect(navigated).toEqual(["remote", "storage"]);
  });

  test("handles loading, error, partial-section error, and unknown/remote states without fabricating 0 or healthy", async () => {
    let resolveRuntime: ((res: Response) => void) | null = null;
    let resolveSafety: ((res: Response) => void) | null = null;

    const pendingFetch = ((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/system/runtime")) {
        return new Promise<Response>(resolve => { resolveRuntime = resolve; });
      }
      return new Promise<Response>(resolve => { resolveSafety = resolve; });
    }) as typeof globalThis.fetch;

    dom = installDom({ lang: "en", fetch: pendingFetch, mirrorWindowFetch: true, createHost: true });
    const { container } = await dom.mount(
      <LanguageProvider>
        <Engine apiBase="http://127.0.0.1:4310" navigate={() => {}} />
      </LanguageProvider>,
    );
    await flushRender(2);

    expect(container.textContent).toContain("Loading runtime details");
    expect(container.querySelectorAll('[aria-busy="true"]').length).toBe(6);

    const remotePartial = {
      schema: "ocx.system-runtime/1",
      schemaVersion: 1,
      scope: "remote",
      source: "proxy",
      observedAt: "2027-01-02T12:05:00.000Z",
      partial: true,
      sections: { engine: "ok", wasm: "error", helpers: "ok", storage: "ok", update: "ok" },
      engine: {
        status: "ok",
        active: { engine: "ts", version: "0.9.5", buildSha: null, startedAt: null, runtimeRole: "hub" },
        selection: { status: "ok", engine: "ts", blockerCount: 1 },
      },
      wasm: { status: "error", enabled: null, backend: "unknown", abiVersion: null },
      helpers: { status: "ok", remoteLinkRole: "unknown", remoteLinkListenerState: "unknown" },
      storage: { status: "ok", stateManifestSchema: null, manifestStatus: "unknown" },
      update: { status: "ok", jobStatus: "unknown", rollbackEligible: null },
    };

    await act(async () => {
      resolveRuntime?.(new Response(JSON.stringify(remotePartial), { status: 200, headers: { "content-type": "application/json" } }));
      resolveSafety?.(new Response("boom", { status: 500 }));
    });
    await flushRender();

    const text = container.textContent ?? "";
    expect(text).toContain("Remote scope");
    expect(text).toContain("Server reported 1 blocker(s). Detailed reasons require a local session.");
    expect(text).toContain("Could not load this status section.");
    expect(text).toContain("Status details are currently unknown.");
    expect(text.toLowerCase()).not.toContain("healthy");

    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBeGreaterThanOrEqual(2);

    const h1Count = container.querySelectorAll("h1").length;
    const h2Count = container.querySelectorAll("h2").length;
    const h3Count = container.querySelectorAll("h3").length;
    expect(h1Count).toBe(1);
    expect(h2Count).toBe(6);
    expect(h3Count).toBe(0);
    expect(container.querySelectorAll("dl > div > code").length).toBe(0);
  });

  test("surfaces stale-data refresh failure on /api/feature-safety, handles degraded safety files and unknown restartRequired, and strips relay prefixes from /recovery", async () => {
    expect(resolveRecoveryHref("")).toBe("/recovery");
    expect(resolveRecoveryHref("/api/machine/hub-relay")).toBe("/recovery");
    expect(resolveRecoveryHref("http://127.0.0.1:4310/api/machine/hub-relay")).toBe("http://127.0.0.1:4310/recovery");

    let safetyCalls = 0;
    const fetchMock = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/system/runtime")) {
        return new Response(
          JSON.stringify(
            localRuntimeFixture({
              engine: {
                ...localRuntimeFixture().engine,
                selection: { status: "unknown", requested: null, engine: null, blockers: [] },
              },
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/feature-safety")) {
        safetyCalls += 1;
        if (safetyCalls === 1) {
          return new Response(
            JSON.stringify({
              file: { status: "unreadable", unknown: [] },
              env: { variable: "OCX_DISABLE_FEATURES", unknown: [] },
              features: [
                {
                  id: "wasm-core",
                  disabled: false,
                  disabledBy: [],
                  restartRequired: null,
                  takesEffect: "restart",
                  summary: "",
                  whenDisabled: "",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("upstream failure", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    dom = installDom({ lang: "en", fetch: fetchMock, mirrorWindowFetch: true, createHost: true });
    const { container } = await dom.mount(
      <LanguageProvider>
        <Engine apiBase="/api/machine/hub-relay" navigate={() => {}} />
      </LanguageProvider>,
    );
    await flushRender();

    const recoveryLink = container.querySelector<HTMLAnchorElement>('a[href="/recovery"]');
    expect(recoveryLink).not.toBeNull();
    expect(container.querySelector('a[href*="/hub-relay/recovery"]')).toBeNull();

    const initialText = container.textContent ?? "";
    expect(initialText).toContain("Engine selection diagnostics are currently unavailable.");
    expect(initialText).toContain("Degraded");
    expect(initialText).toContain("Safety file is unreadable or invalid; switch state may be incomplete.");
    expect(initialText).not.toContain("No feature kill-switches are currently disabled.");
    expect(initialText).not.toContain("No restart pending");

    const refreshButton = Array.from(container.querySelectorAll("button"))
      .find(btn => btn.textContent?.includes("Refresh"));
    expect(refreshButton).toBeDefined();
    await act(async () => {
      refreshButton?.click();
    });
    await flushRender();

    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain("Could not load this status section.");
  });

  test("localizes server unknown sentinels instead of leaking raw English unknown", async () => {
    const fetchMock = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/system/runtime")) {
        return new Response(
          JSON.stringify(
            localRuntimeFixture({
              wasm: {
                ...localRuntimeFixture().wasm,
                fallbackReason: "unknown",
              },
              storage: {
                ...localRuntimeFixture().storage,
                writtenBy: { version: "unknown", engine: "unknown" },
              },
              update: {
                ...localRuntimeFixture().update,
                rollback: { journalStatus: "known", phase: "unknown", eligible: null, reason: "unknown" },
              },
            }),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify(
          featureSafetyFixture({
            features: [
              {
                id: "wasm-core",
                disabled: true,
                disabledBy: ["file"],
                restartRequired: null,
                takesEffect: "unknown",
                summary: "",
                whenDisabled: "",
              },
            ],
          }),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    dom = installDom({ lang: "ko", fetch: fetchMock, mirrorWindowFetch: true, createHost: true });
    const { container } = await dom.mount(
      <LanguageProvider>
        <Engine apiBase="" navigate={() => {}} />
      </LanguageProvider>,
    );
    await flushRender(10);

    const codeTexts = Array.from(container.querySelectorAll("code")).map(el => el.textContent);
    expect(codeTexts).not.toContain("unknown");
    expect(codeTexts.some(t => t?.includes("unknown"))).toBe(false);
    expect(container.textContent).toContain("알 수 없음");
  });
});
