import { afterEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Switch } from "../src/ui";

/**
 * WP1 rendered-DOM contract
 * (devlog/_fin/260830_models_provider_header/020_control_affordances.md).
 *
 * The sibling .ts file pins source invariants. This file proves the property the
 * audit said a substring check cannot reach: the visible label ACTIVATES the
 * switch. An earlier revision rendered the label as an `aria-hidden` sibling span,
 * which read correctly and looked correct but left the hit target as the 34x20
 * knob, so clicking the words did nothing.
 */

let dom: DomHarness | null = null;
let win: Window;
let root: Root | null = null;
let host: HTMLElement;

function mount(node: React.ReactElement) {
  dom?.restore();
  dom = installDom({ omit: ["localStorage"], createHost: true });
  win = dom.window;
  host = dom.host;
  act(() => { root = dom.trackRoot(createRoot(host)); root.render(node); });
  return host;
}

afterEach(async () => {
  try {
    await dom?.teardown(root);
  } finally {
    root = null;
    dom = null;
  }
});

test("clicking the visible label toggles the switch", () => {
  let clicks = 0;
  const el = mount(<Switch on={false} onClick={() => { clicks += 1; }} label="Use default aliases" showLabel />);

  const text = el.querySelector(".switch-labeled-text");
  expect(text?.textContent).toBe("Use default aliases");

  // The words must be INSIDE the button, otherwise they are decoration.
  const button = el.querySelector("button.switch");
  expect(button?.contains(text as never)).toBe(true);

  act(() => { (text as never as HTMLElement).dispatchEvent(new win.MouseEvent("click", { bubbles: true }) as never); });
  expect(clicks).toBe(1);
});

test("a labeled switch is named by its visible words, and exactly once", () => {
  const el = mount(<Switch on onClick={() => {}} label="Default window / cap" showLabel />);
  const button = el.querySelector("button.switch")!;

  // aria-label would OVERRIDE the visible text and break Label-in-Name.
  expect(button.getAttribute("aria-label")).toBeNull();
  // aria-hidden on the text would leave the button with no name at all.
  expect(el.querySelector(".switch-labeled-text")?.getAttribute("aria-hidden")).toBeNull();
  expect(button.textContent).toContain("Default window / cap");
  expect(button.getAttribute("role")).toBe("switch");
  expect(button.getAttribute("aria-checked")).toBe("true");
  expect(button.getAttribute("aria-pressed")).toBeNull();
});

test("an unlabeled switch keeps aria-label and gains no redundant title", () => {
  const el = mount(<Switch on={false} onClick={() => {}} label="Keep native" />);
  const button = el.querySelector("button.switch")!;

  expect(button.getAttribute("aria-label")).toBe("Keep native");
  expect(button.getAttribute("role")).toBe("switch");
  expect(button.getAttribute("aria-checked")).toBe("false");
  // HTML-AAM maps title to the accessible DESCRIPTION when aria-describedby is
  // absent. Copying the name into it announces the control twice.
  expect(button.getAttribute("title")).toBeNull();
  expect(button.querySelector(".switch-labeled-text")).toBeNull();
});

test("title stays opt-in and does not displace the accessible name", () => {
  const el = mount(<Switch on={false} onClick={() => {}} label="Shadow call" title="Explains the shadow lane" />);
  const button = el.querySelector("button.switch")!;
  expect(button.getAttribute("title")).toBe("Explains the shadow lane");
  expect(button.getAttribute("aria-label")).toBe("Shadow call");
});

test("a tri-state bulk control keeps pressed-button semantics", () => {
  const el = mount(<Switch on={false} mixed onClick={() => {}} label="All profiles" />);
  const button = el.querySelector("button.switch")!;
  expect(button.getAttribute("role")).toBeNull();
  expect(button.getAttribute("aria-checked")).toBeNull();
  expect(button.getAttribute("aria-pressed")).toBe("mixed");
  act(() => root!.render(<Switch on mixed={false} onClick={() => {}} label="All profiles" />));
  expect(button.getAttribute("role")).toBeNull();
  expect(button.getAttribute("aria-checked")).toBeNull();
  expect(button.getAttribute("aria-pressed")).toBe("true");
});
