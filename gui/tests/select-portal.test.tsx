import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import type { Root } from "react-dom/client";
import { Select } from "../src/ui";

// Mounted regressions for #340 / PR #393: Select portals by default so menus flip inside the
// viewport. The language menu is the explicit opt-out (portal={false} + placement="right") so its
// glass fallback + mobile upward-placement CSS still apply as a .custom-select descendant.

let dom: DomHarness;
let testWindow: Window;

beforeEach(() => {
  dom = installDom({ omit: ["localStorage"] });
  testWindow = dom.window;
});

afterEach(async () => { await dom.teardown(); });

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
];

async function mountAndOpen(node: React.ReactElement): Promise<{ container: HTMLElement; root: Root }> {
  const { createRoot } = await import("react-dom/client");
  // A bounded, clipping card the Claude settings dropdowns live inside.
  const card = document.createElement("div");
  card.className = "settings-card";
  card.style.overflow = "hidden";
  document.body.append(card);
  let root!: Root;
  await act(async () => {
    root = dom.trackRoot(createRoot(card));
    root.render(node);
  });
  // Open the dropdown by clicking the trigger.
  const trigger = card.querySelector<HTMLButtonElement>("button.select-trigger");
  await act(async () => { trigger?.dispatchEvent(new testWindow.MouseEvent("click", { bubbles: true }) as unknown as MouseEvent); });
  return { container: card, root };
}

test("a portal Select renders its dropdown under document.body, outside the clipping card", async () => {
  const { container, root } = await mountAndOpen(
    <Select value="a" options={OPTIONS} onChange={() => {}} label="Backend" />,
  );
  const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]');
  expect(listbox).not.toBeNull();
  // The dropdown must NOT be nested inside the clipping card (that's the whole point of #340).
  expect(container.contains(listbox)).toBe(false);
  // Portaled dropdowns get the portal marker class and fixed positioning.
  expect(listbox?.className).toContain("select-dropdown-portal");
  await act(async () => { root.unmount(); });
});

test("a non-portal Select (language-menu contract) stays inside .custom-select and keeps .select-dropdown-beside", async () => {
  const { container, root } = await mountAndOpen(
    <Select value="a" options={OPTIONS} onChange={() => {}} label="Language" placement="right" portal={false} />,
  );
  // Not portaled: nothing lands directly under body outside the mount container.
  const bodyListboxes = Array.from(document.body.querySelectorAll<HTMLElement>('[role="listbox"]'));
  expect(bodyListboxes.length).toBe(1);
  const listbox = bodyListboxes[0];
  // It remains a descendant of the .custom-select wrapper (contextual glass + mobile rules apply).
  expect(container.querySelector(".custom-select")?.contains(listbox)).toBe(true);
  expect(listbox.className).toContain("select-dropdown-beside");
  expect(listbox.className).not.toContain("select-dropdown-portal");
  await act(async () => { root.unmount(); });
});
