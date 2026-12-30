import type { KeyboardEvent } from "react";
import { canonicalHashPath } from "../app-routing";

export type LogsTab = "logs" | "debug" | "history";

export function readTabFromHash(): LogsTab {
  const path = canonicalHashPath(window.location.hash);
  if (path === "logs/debug" || path === "debug" || path === "debug/legacy") return "debug";
  if (path === "logs/history") return "history";
  return "logs";
}

export function selectLogsTab(next: LogsTab) {
  window.location.hash = next === "debug" ? "logs/debug" : next === "history" ? "logs/history" : "logs";
}

export function logsTabKeyDown(e: KeyboardEvent) {
  if (!["ArrowLeft", "Home", "ArrowRight", "End"].includes(e.key)) return;
  const tabs = (["logs", "debug", "history"] as const).filter(tab => document.getElementById(`logs-tab-${tab}`));
  const current = tabs.findIndex(tab => document.getElementById(`logs-tab-${tab}`) === document.activeElement);
  if (tabs.length === 0) return;
  const target = e.key === "Home" ? tabs[0]! : e.key === "End" ? tabs.at(-1)! : tabs[(current + (e.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length] ?? tabs[0]!;
  e.preventDefault();
  selectLogsTab(target);
  document.getElementById(`logs-tab-${target}`)?.focus();
}
