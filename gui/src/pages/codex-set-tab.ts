import type { KeyboardEvent } from "react";

type CodexSetTab = "multiauth" | "prompt" | "desktop" | "cli";
const tabs: readonly CodexSetTab[] = ["multiauth", "prompt", "desktop", "cli"];

export function readCodexSetTabFromHash(): CodexSetTab {
  const hash = window.location.hash.replace(/^#\/?/, "");
  return hash === "codex-set/desktop" ? "desktop" : hash === "codex-set/prompt" ? "prompt" : hash === "codex-set/cli" ? "cli" : "multiauth";
}

export function selectCodexSetTab(next: CodexSetTab): void {
  window.location.hash = next === "multiauth" ? "codex-set" : `codex-set/${next}`;
}

export function codexSetTabKeyDown(e: KeyboardEvent): void {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  e.preventDefault();
  const current = tabs.indexOf(readCodexSetTabFromHash());
  const index = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (current + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  const next = tabs[index]!; selectCodexSetTab(next);
  document.getElementById(`codex-set-tab-${next}`)?.focus();
}
