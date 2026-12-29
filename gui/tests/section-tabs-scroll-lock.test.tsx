import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { SectionTabs } from "../src/components/section-tabs";
import { sectionAnchorId } from "../src/section-anchors";

let dom: DomHarness;

const observers: Array<{ callback: IntersectionObserverCallback; nodes: Element[]; rootMargin?: string }> = [];

function emitIntersecting(id: string) {
  for (const record of observers) {
    const target = record.nodes.find(node => node.id === id);
    if (!target) continue;
    record.callback([{
      isIntersecting: true,
      target,
      boundingClientRect: { top: 100 } as DOMRectReadOnly,
    } as IntersectionObserverEntry], {} as IntersectionObserver);
  }
}

beforeEach(() => {
  dom = installDom({ omit: ["localStorage"] });
  observers.length = 0;
  class MockIntersectionObserver implements IntersectionObserver {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds: readonly number[] = [];
    #callback: IntersectionObserverCallback;
    #nodes: Element[] = [];

    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.#callback = callback;
      observers.push({ callback: this.#callback.bind(this), nodes: this.#nodes, rootMargin: options?.rootMargin });
    }

    observe(node: Element) {
      this.#nodes.push(node);
    }

    unobserve(node: Element) {
      this.#nodes = this.#nodes.filter(n => n !== node);
    }

    disconnect() {
      this.#nodes = [];
    }

    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  }
  dom.setGlobal("IntersectionObserver", MockIntersectionObserver);
});

test("a mobile shell offset updates the observer without changing default section behavior", async () => {
  const original = window.matchMedia;
  let listener: (() => void) | undefined;
  const query = { matches: true, addEventListener: (_name: string, callback: () => void) => { listener = callback; }, removeEventListener: () => { listener = undefined; } };
  window.matchMedia = (() => query) as unknown as typeof window.matchMedia;
  const container = document.createElement("div"); document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const root = dom.trackRoot(createRoot(container));
  try {
    await act(async () => root.render(<><SectionTabs scope="audio" items={[{ id: "dictation", label: "Dictation" }]} ariaLabel="Audio" mobileReadingLine={108} /><div id={sectionAnchorId("audio", "dictation")} /></>));
    expect(observers.at(-1)?.rootMargin).toBe("-108px 0px -60% 0px");
    await act(async () => { query.matches = false; listener?.(); });
    expect(observers.at(-1)?.rootMargin).toBe("-72px 0px -60% 0px");
  } finally {
    await act(async () => root.unmount());
    expect(listener).toBeUndefined();
    window.matchMedia = original; container.remove();
  }
});

afterEach(async () => {
  await dom.teardown();
});

function tabButton(container: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button[role='tab']"))
    .find(button => (button.textContent ?? "").includes(label));
  if (!found) throw new Error(`tab not found: ${label}`);
  return found as HTMLButtonElement;
}

test("clicking Coverage ignores intermediate scroll-spy updates until Coverage is visible", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);

  const items = [
    { id: "overview", label: "Overview" },
    { id: "models", label: "Models" },
    { id: "providers", label: "Providers" },
    { id: "coverage", label: "Coverage" },
  ];

  let root!: Root;
  await act(async () => {
    root = dom.trackRoot(createRoot(container));
    root.render(
      <>
        <SectionTabs scope="usage" items={items} ariaLabel="Usage sections" />
        {items.map(item => (
          <div key={item.id} id={sectionAnchorId("usage", item.id)}>{item.label}</div>
        ))}
      </>,
    );
  });

  expect(tabButton(container, "Overview").className).toContain("page-tab--active");

  await act(async () => {
    tabButton(container, "Coverage").click();
  });
  expect(tabButton(container, "Coverage").className).toContain("page-tab--active");

  // Smooth scroll passes Models/Providers; without a lock the spy would steal the highlight.
  await act(async () => {
    emitIntersecting(sectionAnchorId("usage", "models"));
    emitIntersecting(sectionAnchorId("usage", "providers"));
  });
  expect(tabButton(container, "Coverage").className).toContain("page-tab--active");
  expect(tabButton(container, "Models").className).not.toContain("page-tab--active");
  expect(tabButton(container, "Providers").className).not.toContain("page-tab--active");

  await act(async () => {
    emitIntersecting(sectionAnchorId("usage", "coverage"));
  });
  expect(tabButton(container, "Coverage").className).toContain("page-tab--active");

  await act(async () => { root.unmount(); });
  container.remove();
});
