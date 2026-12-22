import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Suspense } from "react";
import type { Root } from "react-dom/client";
import ErrorBoundary from "../src/components/ErrorBoundary";
import { createBootScreen } from "../src/boot-screen";
import { retryableLazy } from "../src/lib/retryable-lazy";

const domGlobals = ["document", "window", "navigator", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousDom: Record<(typeof domGlobals)[number], PropertyDescriptor | undefined>;
let win: Window;
let root: Root | null = null;
let originalConsoleError: typeof console.error;

beforeEach(() => {
  previousDom = Object.fromEntries(
    domGlobals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  ) as typeof previousDom;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  originalConsoleError = console.error;
  console.error = () => {};
});

afterEach(async () => {
  console.error = originalConsoleError;
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  for (const key of domGlobals) {
    const desc = previousDom[key];
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  await win.happyDOM?.close?.();
});

describe("retryableLazy with ErrorBoundary", () => {
  test("the initial screen exposes recovery and retries a rejected import", async () => {
    let attempts = 0;
    const Boot = createBootScreen(async () => {
      if (++attempts === 1) throw new Error("initial chunk failed");
      return { default: () => <div data-recovered>Started</div> };
    });
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      root = createRoot(host);
      root.render(<Suspense fallback={null}><Boot /></Suspense>);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("initial chunk failed");
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button")!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(attempts).toBe(2);
    expect(host.querySelector("[data-recovered]")?.textContent).toBe("Started");
  });

  test("recovers from a rejected route chunk when clicking Reload", async () => {
    let attempts = 0;
    const FlakyRoute = retryableLazy(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Failed to fetch dynamically imported module");
      return {
        default: function RecoveredPage({ label }: { label: string }) {
          return <div data-recovered>{label}</div>;
        },
      };
    });

    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");

    await act(async () => {
      root = createRoot(host);
      root.render(
        <ErrorBoundary
          pageName="Providers"
          title="Page error"
          message="Something went wrong"
          detailsLabel="Details"
          reloadLabel="Reload"
        >
          <Suspense fallback={<div data-loading>Loading</div>}>
            <FlakyRoute label="Recovered providers" />
          </Suspense>
        </ErrorBoundary>,
      );
      await Promise.resolve();
    });

    expect(attempts).toBe(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Failed to fetch dynamically imported module");
    expect(host.querySelector("[data-recovered]")).toBeNull();

    const reloadBtn = host.querySelector<HTMLButtonElement>("button");
    expect(reloadBtn?.textContent).toBe("Reload");
    await act(async () => {
      reloadBtn!.click();
      await Promise.resolve();
    });

    expect(attempts).toBe(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("[data-recovered]")?.textContent).toBe("Recovered providers");
  });

  test("recovers from a rejected route chunk after navigating away and back", async () => {
    let attempts = 0;
    const FlakyRoute = retryableLazy(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("chunk 502");
      return {
        default: function RecoveredPage() {
          return <div data-recovered>Models loaded</div>;
        },
      };
    });

    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    root = createRoot(host);

    const renderPage = (page: "models" | "home") => (
      <ErrorBoundary
        key={page}
        pageName={page}
        title="Page error"
        message="Something went wrong"
        detailsLabel="Details"
        reloadLabel="Reload"
      >
        <Suspense fallback={<div data-loading>Loading</div>}>
          {page === "models" ? <FlakyRoute /> : <div data-home>Home</div>}
        </Suspense>
      </ErrorBoundary>
    );

    await act(async () => {
      root!.render(renderPage("models"));
      await Promise.resolve();
    });
    expect(attempts).toBe(1);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("chunk 502");

    // Navigate away to Home (unmounts the failed Models ErrorBoundary).
    await act(async () => {
      root!.render(renderPage("home"));
    });
    expect(host.querySelector("[data-home]")?.textContent).toBe("Home");

    // Navigate back to Models — must retry import() and mount cleanly.
    await act(async () => {
      root!.render(renderPage("models"));
      await Promise.resolve();
    });
    expect(attempts).toBe(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("[data-recovered]")?.textContent).toBe("Models loaded");
  });
});
