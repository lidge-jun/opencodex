import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import type { OcxConfig } from "../../src/types";
import { createLinkListenerLifecycle, linkListenerOwnsTarget } from "../../src/server/index/link-listener";
import { createOptionalListenerSet } from "../../src/server/index/optional-listeners";
import { emptyLinkStore, type LinkStore } from "../../src/link/store";
import { fetchBoundLinkRelay } from "../../src/client/link-relay-transport";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const LINK_ID = "link-key";
let tempHome = "";
const servers: Array<Server<unknown>> = [];

function store(listenerPort: number | null = null): LinkStore {
  return {
    version: 1,
    listenerPort,
    links: [{
      id: "lnk_0123456789abcdef",
      alias: "lifecycle-test",
      direction: "client-initiated",
      hostKeyFingerprint: "SHA256:abcdefghijklmnop",
      tunnelPort: 2222,
      apiKeyId: LINK_ID,
      createdAt: "2026-09-25T00:00:00.000Z",
    }],
  };
}

function context() {
  return { maxRequestBodySize: 1024 * 1024, dispatch: async () => new Response("link-handler") };
}

function wrappedServer(actual: Server<unknown>, stop: () => Promise<void>): Server<unknown> {
  const wrapper = Object.create(actual) as Server<unknown> & { port: number; stop: () => Promise<void> };
  Object.defineProperty(wrapper, "port", { value: actual.port, enumerable: true });
  wrapper.stop = stop;
  return wrapper;
}

function makeLifecycle(current: { value: LinkStore }, overrides: Parameters<typeof createLinkListenerLifecycle>[0] = {}) {
  return createLinkListenerLifecycle({
    storePath: join(tempHome, "links.json"),
    readStore: () => current.value,
    ...overrides,
  });
}

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map(server => server.stop(true)));
  if (tempHome) removeTreeWithRetry(tempHome);
  tempHome = "";
});

describe("hub-link listener lifecycle", () => {
  test("optional listener start only starts its supervisor after a successful bind", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-optional-bind-"));
    const current = { value: store() };
    let bindFails = true;
    let supervisorStarts = 0;
    const listeners = createOptionalListenerSet({
      storePath: join(tempHome, "links.json"),
      readStore: () => current.value,
      writeStore: (_path, next) => { current.value = next; },
      warn: () => {},
      serve: options => {
        if (bindFails) throw Object.assign(new Error("address already in use"), { code: "EADDRINUSE" });
        const bound = Bun.serve(options);
        servers.push(bound);
        return bound;
      },
    });
    listeners.linkSupervisor().start = () => { supervisorStarts += 1; };
    const cfg = { port: 0, defaultProvider: "mock", providers: {
      mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1" },
    } } as OcxConfig;
    const start = { config: cfg, publicPort: 0, requestedPort: 0,
      maxRequestBodySize: 1024, dispatch: context().dispatch };
    try {
      listeners.start(start);
      expect(listeners.status()).toEqual({ state: "failed", port: null, reason: "bind" });
      expect(supervisorStarts).toBe(0);

      bindFails = false;
      listeners.start(start);
      expect(listeners.status().state).toBe("listening");
      expect(supervisorStarts).toBe(1);
      expect(current.value.listenerPort).toBe(listeners.status().port);
    } finally {
      await listeners.stop();
    }
  });

  test("a disabled or expired link key proves no link session, like a deleted key", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-inactive-key-"));
    const current = { value: store() };
    const secret = "ocx_data_" + "l".repeat(40);
    const cfg = { port: 0, providers: {}, defaultProvider: "test", claudeCode: { enabled: false },
      apiKeys: [{ id: LINK_ID, name: "link", key: secret, createdAt: "2026-09-25T00:00:00.000Z" }] } as OcxConfig;
    const listeners = createOptionalListenerSet({
      storePath: join(tempHome, "links.json"),
      readStore: () => current.value,
      writeStore: (_path, next) => { current.value = next; },
      warn: () => {},
    });
    listeners.linkSupervisor().start = () => {};
    listeners.linkSupervisor().stop = async () => {};
    listeners.start({ config: cfg, publicPort: 0, maxRequestBodySize: 1024, dispatch: async () => new Response("relayed") });
    const port = listeners.status().port!;
    const relay = async () => (await fetchBoundLinkRelay(
      { tunnelPort: port, admissionKey: secret, apiKeyId: LINK_ID, linkId: current.value.links[0]!.id },
      `http://127.0.0.1:${port}/v1/models`, {},
    )).text();
    const key = cfg.apiKeys![0]!;
    try {
      expect(await relay()).toBe("relayed");
      key.disabled = true;
      await expect(relay()).rejects.toThrow();
      delete key.disabled;
      key.expiresAt = new Date(Date.now() - 1).toISOString();
      await expect(relay()).rejects.toThrow();
      key.expiresAt = new Date(Date.now() + 60_000).toISOString();
      expect(await relay()).toBe("relayed");
    } finally {
      await listeners.stop();
    }
  });

  test("degrades a bind collision while an independent public listener stays healthy", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-bind-"));
    const publicServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("public-ok") });
    servers.push(publicServer);
    const warnings: string[] = [];
    const lifecycle = makeLifecycle({ value: store(45678) }, {
      warn: message => warnings.push(message),
      serve: () => {
        const error = new Error("address already in use") as Error & { code: string };
        error.code = "EADDRINUSE";
        throw error;
      },
    });
    lifecycle.start(context());
    await lifecycle.ensureStarted();
    expect(warnings.join("\n")).toMatch(/bind failed/);
    expect(lifecycle.status()).toEqual({ state: "failed", port: null, reason: "bind" });
    expect(await (await fetch(publicServer.url)).text()).toBe("public-ok");
    expect(lifecycle.linkAdmissionKeyIds()).toEqual(new Set([LINK_ID]));
    // Removing the last link after a failed bind leaves nothing to report as failed.
    await lifecycle.close();
    expect(lifecycle.status()).toEqual({ state: "off", port: null, reason: null });
  });

  test("only a successfully bound listener owns a reverse-forward target", () => {
    expect(linkListenerOwnsTarget({ state: "failed", port: null, reason: "bind" })).toBe(false);
    expect(linkListenerOwnsTarget({ state: "off", port: null, reason: null })).toBe(false);
    expect(linkListenerOwnsTarget({ state: "listening", port: 45678, reason: null })).toBe(true);
  });

  test("closes the real link socket when listenerPort persistence fails", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-write-"));
    const publicServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("public-ok") });
    servers.push(publicServer);
    let stopCalled: (() => void) | undefined;
    const stopped = new Promise<void>(resolve => { stopCalled = resolve; });
    let bound: Server<unknown> | undefined;
    const lifecycle = makeLifecycle({ value: store() }, {
      writeStore: () => { throw new Error("persist failed"); },
      serve: options => {
        const actual = Bun.serve(options);
        servers.push(actual);
        bound = wrappedServer(actual, async () => { stopCalled?.(); await actual.stop(true); });
        return bound;
      },
    });
    lifecycle.start(context());
    await lifecycle.ensureStarted();
    await stopped;
    expect(bound).toBeDefined();
    expect(lifecycle.ownsListener(bound!)).toBe(false);
    expect(lifecycle.status()).toEqual({ state: "failed", port: null, reason: "persist" });
    expect(await (await fetch(publicServer.url)).text()).toBe("public-ok");
  });

  test("shares the same in-flight ensureStarted promise", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-flight-"));
    const current = { value: store() };
    let bindCount = 0;
    const lifecycle = makeLifecycle(current, {
      writeStore: (_path, next) => { current.value = next; },
      serve: options => {
        bindCount += 1;
        const actual = Bun.serve(options);
        servers.push(actual);
        return actual;
      },
    });
    lifecycle.start(context());
    const first = lifecycle.ensureStarted();
    const second = lifecycle.ensureStarted();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(bindCount).toBe(1);
    expect(lifecycle.status().state).toBe("listening");
  });

  test("does not rebind until a close has completed", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-close-order-"));
    const current = { value: store() };
    let bindCount = 0;
    let releaseStop!: () => void;
    const stopEntered = new Promise<void>(resolve => {
      const release = () => resolve();
      releaseStop = release;
    });
    const lifecycle = makeLifecycle(current, {
      writeStore: (_path, next) => { current.value = next; },
      serve: options => {
        bindCount += 1;
        const actual = Bun.serve(options);
        servers.push(actual);
        return wrappedServer(actual, async () => { await stopEntered; await actual.stop(true); });
      },
    });
    lifecycle.start(context());
    const close = lifecycle.close();
    const ensure = lifecycle.ensureStarted();
    expect(bindCount).toBe(1);
    releaseStop();
    await close;
    await ensure;
    expect(bindCount).toBe(2);
    await lifecycle.close();
    expect(lifecycle.status()).toEqual({ state: "off", port: null, reason: null });
  });

  test("stop fences ensureStarted queued behind a pending close", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-stop-race-"));
    const current = { value: store() };
    let bindCount = 0;
    let releaseStop!: () => void;
    const stopEntered = new Promise<void>(resolve => { releaseStop = resolve; });
    const lifecycle = makeLifecycle(current, {
      writeStore: (_path, next) => { current.value = next; },
      serve: options => {
        bindCount += 1;
        const actual = Bun.serve(options);
        servers.push(actual);
        return wrappedServer(actual, async () => { await stopEntered; await actual.stop(true); });
      },
    });
    lifecycle.start(context());
    const port = servers[0]!.port;
    const close = lifecycle.close();
    const ensure = lifecycle.ensureStarted();
    const stop = lifecycle.stop();
    releaseStop();
    await Promise.all([close, ensure, stop]);
    expect(bindCount).toBe(1);
    expect(lifecycle.status()).toEqual({ state: "off", port: null, reason: null });
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });

  test("persists the port onto the latest store snapshot", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-store-race-"));
    const initial = store();
    const latest: LinkStore = {
      ...initial,
      links: [...initial.links, {
        ...initial.links[0]!,
        id: "lnk_fedcba9876543210",
        alias: "concurrent-link",
        apiKeyId: "concurrent-key",
      }],
    };
    let reads = 0;
    let persisted: LinkStore | undefined;
    const warnings: string[] = [];
    const lifecycle = createLinkListenerLifecycle({
      storePath: join(tempHome, "links.json"),
      readStore: () => {
        reads += 1;
        return reads === 1 ? initial : latest;
      },
      writeStore: (_path, next) => { persisted = next; },
      warn: message => warnings.push(message),
      serve: options => {
        const actual = Bun.serve(options);
        servers.push(actual);
        return actual;
      },
    });
    lifecycle.start(context());
    await lifecycle.ensureStarted();
    expect(reads).toBe(2);
    expect(persisted?.links).toEqual(latest.links);
    expect(persisted?.listenerPort).toBe(servers[0]!.port);
    expect(lifecycle.status()).toEqual({ state: "listening", port: servers[0]!.port, reason: null });
    expect(warnings).toEqual([]);
    await lifecycle.stop();
  });

  test("gives up a socket whose port lost to another writer, then binds the stored port", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-port-conflict-"));
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const storedPort = probe.port!;
    await probe.stop(true);
    const initial = store();
    const latest: LinkStore = { ...initial, listenerPort: storedPort };
    let bound = false;
    let boundPort = 0;
    let writes = 0;
    const warnings: string[] = [];
    const lifecycle = createLinkListenerLifecycle({
      storePath: join(tempHome, "links.json"),
      // The conflicting writer lands between the bind and the persist step.
      readStore: () => (bound ? latest : initial),
      writeStore: () => { writes += 1; },
      warn: message => warnings.push(message),
      serve: options => {
        const actual = Bun.serve(options);
        servers.push(actual);
        if (!bound) boundPort = actual.port!;
        bound = true;
        return actual;
      },
    });
    lifecycle.start(context());
    // start() bound a free port, then found the stored port changed underneath it.
    expect(writes).toBe(0);
    expect(lifecycle.status()).toEqual({ state: "failed", port: null, reason: "persist" });
    expect(warnings.join("\n")).toContain(`stored port ${storedPort} differs from bound port ${boundPort}`);
    await Bun.sleep(10);
    await expect(fetch(`http://127.0.0.1:${boundPort}/`)).rejects.toThrow();
    // The next ensureStarted() binds the port the tunnels actually target.
    await lifecycle.ensureStarted();
    expect(lifecycle.status()).toEqual({ state: "listening", port: storedPort, reason: null });
    expect(writes).toBe(0);
    await lifecycle.stop();
  });

  test("connection is refused after closing the last-link listener", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-last-close-"));
    const current = { value: store() };
    const lifecycle = makeLifecycle(current, {
      writeStore: (_path, next) => { current.value = next; },
      serve: options => {
        const actual = Bun.serve(options);
        servers.push(actual);
        return actual;
      },
    });
    lifecycle.start(context());
    await lifecycle.ensureStarted();
    const listener = servers[0];
    const port = listener?.port;
    expect(port).toBeGreaterThan(0);
    current.value = emptyLinkStore();
    await lifecycle.close();
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });

  test("binds with the public listener's 255-second idle limit so a held relayed turn is not cut", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-idle-"));
    const current = { value: store() };
    let options: Parameters<typeof Bun.serve>[0] | undefined;
    const lifecycle = makeLifecycle(current, {
      writeStore: (_path, next) => { current.value = next; },
      serve: served => {
        options = served;
        const actual = Bun.serve(served);
        servers.push(actual);
        return actual;
      },
    });
    lifecycle.start(context());
    await lifecycle.ensureStarted();
    expect((options as { idleTimeout?: number } | undefined)?.idleTimeout).toBe(255);
    await lifecycle.stop();
  });

  test("a failed startup capture of the Children's route defaults is retried until it succeeds", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-capture-retry-"));
    const current = { value: store() };
    const warnings: string[] = [];
    let attempts = 0;
    const lifecycle = makeLifecycle(current, {
      warn: message => warnings.push(message),
      writeStore: (_path, next) => { current.value = next; },
      serve: served => { const actual = Bun.serve(served); servers.push(actual); return actual; },
      captureRetryDelayMs: () => 1,
      captureRouteDefaults: () => { attempts += 1; if (attempts < 3) throw new Error("config lock busy"); },
    });
    lifecycle.start(context());
    // The listener still serves while the capture is owed.
    expect(lifecycle.status().state).toBe("listening");
    expect(attempts).toBe(1);
    for (let i = 0; i < 100 && attempts < 3; i += 1) await Bun.sleep(5);
    expect(attempts).toBe(3);
    expect(warnings.filter(message => message.includes("route defaults were not captured"))).toHaveLength(1);
    await Bun.sleep(20);
    expect(attempts).toBe(3);
    await lifecycle.stop();
  });

  test("a stopped listener stops retrying an owed capture", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-capture-stop-"));
    let attempts = 0;
    const lifecycle = makeLifecycle({ value: store() }, {
      warn: () => {},
      serve: () => { throw new Error("fixture listener stops here"); },
      captureRetryDelayMs: () => 5,
      captureRouteDefaults: () => { attempts += 1; throw new Error("config lock busy"); },
    });
    lifecycle.start(context());
    await lifecycle.stop();
    await Bun.sleep(30);
    expect(attempts).toBe(1);
  });

  test("a bound listener cancels the owed capture retry when it closes", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-capture-bound-close-"));
    const current = { value: store() };
    let attempts = 0;
    const lifecycle = makeLifecycle(current, {
      warn: () => {},
      writeStore: (_path, next) => { current.value = next; },
      serve: served => { const actual = Bun.serve(served); servers.push(actual); return actual; },
      captureRetryDelayMs: () => 5,
      captureRouteDefaults: () => { attempts += 1; throw new Error("config lock busy"); },
    });
    lifecycle.start(context());
    // The bind succeeded, so this is the bound-listener retry path, not the bind-failure path.
    expect(lifecycle.status().state).toBe("listening");
    expect(attempts).toBe(1);
    await lifecycle.close();
    expect(lifecycle.status()).toEqual({ state: "off", port: null, reason: null });
    await Bun.sleep(30);
    expect(attempts).toBe(1);
    await lifecycle.stop();
  });

  test("a closed listener cancels the owed capture's retry timer like stop", async () => {
    tempHome = mkdtempSync(join(tmpdir(), "ocx-link-capture-close-"));
    let attempts = 0;
    const lifecycle = makeLifecycle({ value: store() }, {
      warn: () => {},
      serve: () => { throw new Error("fixture listener stops here"); },
      captureRetryDelayMs: () => 5,
      captureRouteDefaults: () => { attempts += 1; throw new Error("config lock busy"); },
    });
    lifecycle.start(context());
    await lifecycle.close();
    await Bun.sleep(30);
    expect(attempts).toBe(1);
    await lifecycle.stop();
  });
});
