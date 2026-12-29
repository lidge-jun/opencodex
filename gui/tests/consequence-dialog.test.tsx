import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { installDom, type DomHarness } from "./helpers/dom-harness";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import ConsequenceDialog, { type ConsequenceCopy } from "../src/pages/integrations/ConsequenceDialog";

let dom: DomHarness;
let testWindow: Window;
let container: HTMLElement;
let root: Root | null = null;

const COPY: ConsequenceCopy = {
  titleKey: "integrations.dialog.grok.title",
  changesKey: "integrations.dialog.grok.changes",
  breakageKey: "integrations.dialog.grok.breakage",
  undoKey: "integrations.dialog.grok.undo",
  confirmKey: "integrations.dialog.grok.confirm",
};

beforeEach(() => {
  dom = installDom({ navigatorLanguage: "ko-KR", createHost: true });
  testWindow = dom.window;
  container = dom.host;
});

afterEach(async () => {
  await dom.teardown(root);
  root = null;
});

async function mount(options: { path?: string; onClose?: () => void; onConfirm?: () => void | Promise<void> } = {}) {
  const path = options.path ?? "/live/home/.grok/config.toml";
  await act(async () => {
    root = createRoot(container);
    root.render(
      <LanguageProvider>
        <ConsequenceDialog
          copy={{ ...COPY, vars: { path } }}
          onClose={options.onClose ?? (() => {})}
          onConfirm={options.onConfirm ?? (() => {})}
        />
      </LanguageProvider>,
    );
  });
  return container.querySelector("dialog")!;
}

test("renders the four Korean slots in order with the live path and no side effect", async () => {
  const livePath = "/custom/grok-home/config.toml";
  await mount({ path: livePath });

  const title = container.querySelector("h3")!;
  const paragraphs = [...container.querySelectorAll(".integration-consequence-body > p")];
  expect([title.textContent, ...paragraphs.map(paragraph => paragraph.textContent)]).toEqual([
    "Grok Build 연동을 해제할까요?",
    `${livePath}에서 opencodex가 표시해 둔 블록만 제거합니다. 블록 바깥에 직접 쓴 내용은 그대로 둡니다.`,
    "해제하면 Grok Build에서 opencodex 모델 별칭이 사라집니다. xAI 계정으로 쓰던 모델은 그대로입니다.",
    "opencodex가 loopback 주소로 실행 중이면, 다시 켤 때 지금 쓸 수 있는 모델 목록으로 블록을 새로 씁니다.",
  ]);
  expect(container.querySelector(".integration-consequence-body code")?.textContent).toBe(livePath);
  expect(paragraphs).toHaveLength(3);
  expect(container.querySelector(".modal-actions .btn-primary")?.textContent?.trim()).toBe("해제");
});

test("Escape and backdrop dismissal both invoke onClose", async () => {
  let closes = 0;
  const dialog = await mount({ onClose: () => { closes += 1; } });
  const WindowEvent = (testWindow as unknown as { Event: typeof Event }).Event;
  await act(async () => {
    dialog.dispatchEvent(new WindowEvent("cancel", { bubbles: false, cancelable: true }));
  });
  expect(closes).toBe(1);

  await act(async () => { container.querySelector<HTMLButtonElement>(".modal-backdrop-dismiss")!.click(); });
  expect(closes).toBe(2);
});

test("clicking the action invokes onConfirm", async () => {
  let confirms = 0;
  await mount({ onConfirm: () => { confirms += 1; } });
  await act(async () => { container.querySelector<HTMLButtonElement>(".modal-actions .btn-primary")!.click(); });
  expect(confirms).toBe(1);
});

test("the dialog opens on the visible Close button, never on the invisible backdrop", async () => {
  // showModal() focuses the first focusable descendant, the full-screen backdrop button;
  // Space there dismissed the dialog with no visible focus anywhere.
  await mount();
  const close = container.querySelector<HTMLButtonElement>(".modal-head button")!;
  expect(close.textContent?.trim()).toBe("닫기");
  expect(testWindow.document.activeElement as unknown).toBe(close);
  expect((testWindow.document.activeElement as unknown as HTMLElement).classList.contains("modal-backdrop-dismiss")).toBe(false);
});
