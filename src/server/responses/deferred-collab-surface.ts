import type { OcxMessage, OcxParsedRequest, OcxTool } from "../../types";
import type { CodeModeExecAnalysis } from "./code-mode-collab-surface";

const MULTI_AGENT_V1_NAMESPACE = "multi_agent_v1";
const OPEN_TAG = "<tools>";
const CLOSE_TAG = "</tools>";
const SNAPSHOT_HEADER = "Deferred tool namespaces:";
const ADDED_HEADER = "Added deferred tool namespaces:";
const REMOVED_HEADER = "Removed deferred tool namespaces:";
const EMPTY_STATE = "No deferred tool namespaces remain.";
// A description is opaque: upstream copies its first line verbatim, which may hold any character
// except \n, including U+2028/U+2029 that `.` would refuse.
const ROW = /^- ([^:\s]+)(?:: [\s\S]*)?$/;
const OMISSION = /^\.\.\. \d+ additional namespaces omitted\.$/;

type Fragment =
  | { kind: "malformed" }
  | { kind: "snapshot"; rows: Set<string>; empty: boolean }
  | { kind: "diff"; added: Set<string>; removed: Set<string>; removedOmitted: boolean; empty: boolean };

function parseFragment(text: string): Fragment | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(OPEN_TAG)) return null;
  if (!trimmed.endsWith(CLOSE_TAG) || trimmed.length < OPEN_TAG.length + CLOSE_TAG.length) return { kind: "malformed" };
  const body = trimmed.slice(OPEN_TAG.length, trimmed.length - CLOSE_TAG.length);
  let group: "snapshot" | "added" | "removed" | undefined;
  // Upstream renders each group at most once, Added before Removed, and skips empty groups.
  const seen = new Set<"snapshot" | "added" | "removed">();
  let groupHasEntries = true;
  let empty = false;
  const rows = { snapshot: new Set<string>(), added: new Set<string>(), removed: new Set<string>() };
  let removedOmitted = false;
  const open = (next: "snapshot" | "added" | "removed"): boolean => {
    if (seen.has(next) || !groupHasEntries) return false;
    if (next === "added" && seen.has("removed")) return false;
    seen.add(next);
    group = next;
    groupHasEntries = false;
    return true;
  };
  for (const raw of body.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") continue;
    // The empty-state notice closes the fragment; nothing may follow it.
    if (empty) return { kind: "malformed" };
    if (line === SNAPSHOT_HEADER) { if (!open("snapshot")) return { kind: "malformed" }; continue; }
    if (line === ADDED_HEADER) { if (!open("added")) return { kind: "malformed" }; continue; }
    if (line === REMOVED_HEADER) { if (!open("removed")) return { kind: "malformed" }; continue; }
    if (line === EMPTY_STATE) {
      if (!groupHasEntries) return { kind: "malformed" };
      empty = true;
      continue;
    }
    if (group === undefined) return { kind: "malformed" };
    groupHasEntries = true;
    if (OMISSION.test(line)) {
      if (group === "removed") removedOmitted = true;
      continue;
    }
    const row = ROW.exec(line);
    if (!row) return { kind: "malformed" };
    rows[group].add(row[1]!);
  }
  if (!groupHasEntries) return { kind: "malformed" };
  const sawSnapshot = seen.has("snapshot");
  const sawDiff = seen.has("added") || seen.has("removed");
  if (sawSnapshot && sawDiff) return { kind: "malformed" };
  if (sawSnapshot) return { kind: "snapshot", rows: rows.snapshot, empty };
  if (!sawDiff && !empty) return { kind: "malformed" };
  for (const name of rows.added) if (rows.removed.has(name)) return { kind: "malformed" };
  return { kind: "diff", added: rows.added, removed: rows.removed, removedOmitted, empty };
}

function developerTexts(message: OcxMessage): string[] {
  if (message.role !== "developer") return [];
  if (typeof message.content === "string") return [message.content];
  return message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
}

/** Replays every fragment in input order; true when multi_agent_v1 is currently known deferred. */
function deferredNamespacesIncludeV1(messages: readonly OcxMessage[]): boolean {
  const current = new Set<string>();
  for (const message of messages) {
    for (const text of developerTexts(message)) {
      const fragment = parseFragment(text);
      if (fragment === null) continue;
      switch (fragment.kind) {
        case "malformed":
          current.clear();
          break;
        case "snapshot":
          current.clear();
          for (const name of fragment.rows) current.add(name);
          break;
        case "diff":
          if (fragment.removedOmitted) current.clear();
          for (const name of fragment.added) current.add(name);
          for (const name of fragment.removed) current.delete(name);
          break;
      }
      if (fragment.kind !== "malformed" && fragment.empty) current.clear();
    }
  }
  return current.has(MULTI_AGENT_V1_NAMESPACE);
}

function declaresStructuredToolSearch(tools: readonly OcxTool[] | undefined): boolean {
  return (tools ?? []).some(tool => !tool.namespace && tool.toolSearch === true);
}

export function deferredV1Evidence(parsed: OcxParsedRequest, codeMode: CodeModeExecAnalysis): boolean {
  if (!codeMode.genuineExec && !declaresStructuredToolSearch(parsed.context.tools)) return false;
  return deferredNamespacesIncludeV1(parsed.context.messages);
}

