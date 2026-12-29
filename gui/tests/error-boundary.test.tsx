import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import ErrorBoundary from "../src/components/ErrorBoundary";

let dom: DomHarness;

beforeEach(() => { dom = installDom({ omit: ["localStorage"] }); });

afterEach(async () => { await dom.teardown(); });

test("shows the failed page and recovers when Reload resets the boundary", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  let root: Root;
  let shouldThrow = true;

  function Page() {
    if (shouldThrow) throw new Error("render exploded");
    return <p>Recovered page</p>;
  }

  await act(async () => {
    root = dom.trackRoot(createRoot(container));
    root.render(
      <ErrorBoundary
        pageName="Providers"
        title="Page failed to load"
        message="Try again."
        detailsLabel="Error"
        reloadLabel="Reload"
      >
        <Page />
      </ErrorBoundary>,
    );
  });

  expect(container.textContent).toContain("Providers: Page failed to load");
  expect(container.textContent).toContain("render exploded");

  shouldThrow = false;
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click();
  });

  expect(container.textContent).toContain("Recovered page");
  expect(container.textContent).not.toContain("render exploded");

  await act(async () => {
    root.unmount();
  });
});
