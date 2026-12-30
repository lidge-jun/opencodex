import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { canonicalClientPath, isPlainObject, readJsonObject, type JsonObj } from "../integrations/mcp-client-config";
import { setJsonMember } from "../integrations/mcp-json-edit";
import { type AdvisorMcpSyncOptions, type ClientSpec, type ResolvedClientPaths } from "./client-mcp-specs";
import {
  backupOnceBeforeEdit, publishClientJson, readOwnedArtifacts,
  writeOwnedArtifacts, type OwnedArtifacts, type OwnedArtifactRecords,
} from "./client-mcp-ownership";

export const ADVISOR_SKILL_MARKER = "<!-- ocx-managed:opencodex-advisor-skill:v1 -->";
export const ADVISOR_HOOK_MARKER = "# ocx-managed:opencodex-advisor-hook:v1";

/** POSIX single-quoting: no expansion, command substitution or word splitting happens inside the quotes. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildNoticeHookScript(configDir: string, execPath = process.execPath): string {
  const configFileLiteral = shellQuote(join(configDir, "config.json"));
  const bunLiteral = shellQuote(execPath);
  return `#!/bin/sh
${ADVISOR_HOOK_MARKER}
# Remind external client models that OpenCodex Advisor MCP (\`consult_advisor\`) is active.
set -eu

STDIN_PAYLOAD=""
if [ ! -t 0 ]; then
  STDIN_PAYLOAD=$(cat 2>/dev/null || true)
fi

BUN_BIN=${bunLiteral}
CFG_PATH=${configFileLiteral}
SESSION_ID=""
PROXY_PORT="10100"

[ -f "$CFG_PATH" ] && [ -x "$BUN_BIN" ] || exit 0
if [ -f "$CFG_PATH" ] && [ -x "$BUN_BIN" ]; then
  META=$(BUN_BE_BUN=1 HOOK_STDIN="$STDIN_PAYLOAD" OCX_CFG="$CFG_PATH" "$BUN_BIN" -e '
    import { readFileSync } from "node:fs";
    let ok = "0";
    let port = "10100";
    try {
      const cfg = JSON.parse(readFileSync(process.env.OCX_CFG || "", "utf8"));
      if (typeof cfg?.port === "number" && cfg.port > 0) port = String(cfg.port);
      const adv = cfg?.advisor;
      if (adv?.enabled === true && typeof adv?.model === "string" && adv.model.trim() !== "" && adv?.contextSharingConsent === "v1") ok = "1";
    } catch { /* ignore unreadable config */ }
    let sid = "";
    try {
      const parsed = JSON.parse(process.env.HOOK_STDIN || "{}");
      if (typeof parsed?.session_id === "string" && /^[A-Za-z0-9_-]{4,128}$/.test(parsed.session_id)) {
        sid = parsed.session_id;
      }
    } catch { /* ignore malformed hook stdin */ }
    console.log(ok + "\\t" + port + "\\t" + sid);
  ' 2>/dev/null || echo "0\t10100\t")
  ADVISOR_OK=$(printf '%s' "$META" | cut -f1)
  PROXY_PORT=$(printf '%s' "$META" | cut -f2)
  SESSION_ID=$(printf '%s' "$META" | cut -f3)
  [ "$ADVISOR_OK" = "1" ] || exit 0
fi

# A 2xx status only: redirects are not followed, and an error or redirect status is not a ready proxy.
HEALTH_STATUS=$(curl -sS --noproxy '*' --max-time 0.3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:\${PROXY_PORT}/healthz" 2>/dev/null) || exit 0
case "$HEALTH_STATUS" in 2??) ;; *) exit 0 ;; esac

cat <<'EOF'
[opencodex-advisor] The stronger OpenCodex expert advisor MCP tool \`consult_advisor\` (MCP server \`opencodex-advisor\` / lazy tool \`mcp__opencodex_advisor__consult_advisor\` or \`mcp__opencodex-advisor__consult_advisor\`) is active and ready.
Consult it PROACTIVELY (not only when asked) before committing to a complex/high-risk architecture design, after 2 failed repair attempts on the same issue, or for final verification. If MCP lazy-loading is active, use \`mcp_get\` / \`mcp_call\` on \`mcp__opencodex_advisor__consult_advisor\` with a focused \`question\` and optional \`context\`.
EOF
if [ -n "$SESSION_ID" ]; then
  printf 'Pass sessionId="%s" when available to scope adaptive consultation budgets. Include relevant task material explicitly in context. ' "$SESSION_ID"
else
  printf 'Include relevant task material explicitly in context. MCP-provided session and task IDs never select local transcripts. '
fi
cat <<'EOF'
If it returns status="in_progress" with nextCallArguments ({ "consultationId": "...", "afterElapsedMs": <elapsedMs> }), immediately call it again with nextCallArguments to keep waiting cleanly until finished.
EOF
`;
}

const ADVISOR_SKILL_CONTENT = `---
name: opencodex-advisor
description: Consult the stronger OpenCodex Advisor expert model proactively when making tricky architectural decisions, after 2 failed repair attempts, or before concluding high-risk tasks.
---
${ADVISOR_SKILL_MARKER}

# OpenCodex Advisor (\`consult_advisor\`)

You have access to the stronger OpenCodex Advisor model via \`consult_advisor\` under MCP server \`opencodex-advisor\` (in clients with MCP lazy-loading such as Qoder, call \`mcp_get\` / \`mcp_call\` with \`mcp__opencodex_advisor__consult_advisor\` or \`mcp__opencodex-advisor__consult_advisor\`).

## When to consult proactively
1. **Before locking a complex/high-risk architecture plan**: concurrency/state-machine edge cases, multi-process synchronization, cross-file refactors.
2. **Stuck debugging**: after 2 repair attempts hit the same or similar error — do not blindly guess a 3rd fix before getting an independent review.
3. **Final verification**: before declaring a non-trivial fix complete.

## How to invoke
- Direct MCP clients: call \`consult_advisor({ question, context?, sessionId? })\`.
- Lazy-loading MCP clients (e.g. Qoder): call \`mcp_get({ toolName: "mcp__opencodex_advisor__consult_advisor" })\` or \`mcp_call({ toolName: "mcp__opencodex_advisor__consult_advisor", arguments: { question, context?, sessionId? } })\`.
- Pass \`sessionId\` when available to scope adaptive consultation budgets. MCP-provided session and task IDs never select local transcripts; include relevant task material explicitly in \`context\`.
- If the call returns \`status: "in_progress"\` with \`consultationId\` and \`elapsedMs\`, immediately poll again with \`{ "consultationId": "...", "afterElapsedMs": <elapsedMs> }\` (updating \`afterElapsedMs\` each round avoids duplicate-tool-call guards).
`;

export function advisorHookCommand(hookScriptPath: string): string {
  return shellQuote(hookScriptPath);
}

export function contentSha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type PlainTextFile =
  | { state: "missing" }
  | { state: "text"; text: string }
  | { state: "foreign" }
  | { state: "unreadable"; message: string };

export function inspectPlainTextFile(path: string): PlainTextFile {
  let isPlain: boolean;
  try {
    const stat = lstatSync(path);
    isPlain = stat.isFile() && !stat.isSymbolicLink();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { state: "missing" };
    return { state: "unreadable", message: error instanceof Error ? error.message : String(error) };
  }
  if (!isPlain) return { state: "foreign" };
  try {
    return { state: "text", text: readFileSync(path, "utf8") };
  } catch (error) {
    return { state: "unreadable", message: error instanceof Error ? error.message : String(error) };
  }
}

function readPlainTextFile(path: string): string | null | undefined {
  const file = inspectPlainTextFile(path);
  return file.state === "text" ? file.text : file.state === "missing" ? null : undefined;
}

function matchesArtifact(record: OwnedArtifacts, target: string, sha: string, kind: "hook" | "skill"): boolean {
  const path = kind === "hook" ? record.hookScriptPath : record.skillPath;
  const hash = kind === "hook" ? record.hookScriptSha256 : record.skillSha256;
  return !!path && canonicalClientPath(path) === target && hash === sha;
}

function adoptRewrittenFile(
  artifacts: OwnedArtifactRecords, clientId: string, path: string, previousSha: string, nextSha: string, kind: "hook" | "skill",
): void {
  const target = canonicalClientPath(path);
  for (const [otherId, other] of Object.entries(artifacts)) {
    if (otherId === clientId || !matchesArtifact(other, target, previousSha, kind)) continue;
    artifacts[otherId] = { ...other, [kind === "hook" ? "hookScriptSha256" : "skillSha256"]: nextSha };
  }
}

// Markers are for display. Only a recorded path and hash authorize a rewrite.
function managedFileState(
  artifacts: OwnedArtifactRecords, path: string, desired: string, kind: "hook" | "skill",
): "missing" | "owned" | "same" | "foreign" {
  const text = readPlainTextFile(path);
  if (text === null) return "missing";
  if (text === undefined) return "foreign";
  const target = canonicalClientPath(path);
  const sha = contentSha256(text);
  if (Object.values(artifacts).some(record => matchesArtifact(record, target, sha, kind))) return "owned";
  return text === desired ? "same" : "foreign";
}

function advisorHookGroup(command: string) {
  return { hooks: [{ type: "command", command }] };
}

function scriptPathOfCommand(command: string): string {
  return command.startsWith("'") && command.endsWith("'") ? command.slice(1, -1).replaceAll("'\\''", "'") : command;
}

function hookItemRunsScript(item: unknown, command: string): boolean {
  if (!isPlainObject(item) || typeof item.command !== "string") return false;
  const scriptPath = scriptPathOfCommand(command);
  if (item.command === command || item.command.includes(scriptPath)) return true;
  // The same script reached through another spelling, such as a symlinked config directory.
  return canonicalClientPath(scriptPathOfCommand(item.command)) === canonicalClientPath(scriptPath);
}

export function locateHookCommand(entries: readonly unknown[], command: string): { exact: number[]; other: number } {
  const groupText = JSON.stringify(advisorHookGroup(command));
  const exact: number[] = [];
  let other = 0;
  entries.forEach((entry, index) => {
    if (JSON.stringify(entry) === groupText) {
      exact.push(index);
      return;
    }
    if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
      other += entry.hooks.filter(item => hookItemRunsScript(item, command)).length;
    }
  });
  return { exact, other };
}

export function hookStillRegistered(hookConfigPath: string, command: string, unreadable = true): boolean {
  const read = readJsonObject(hookConfigPath);
  if (read.parseError || !read.doc) return unreadable;
  const list = isPlainObject(read.doc.hooks) && Array.isArray(read.doc.hooks.UserPromptSubmit) ? read.doc.hooks.UserPromptSubmit : [];
  return list.some(entry => isPlainObject(entry) && Array.isArray(entry.hooks) && entry.hooks.some(item => hookItemRunsScript(item, command)));
}

function isSafeTargetDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT";
  }
}

function validHookContainer(doc: JsonObj): boolean {
  return doc.hooks === undefined || (isPlainObject(doc.hooks)
    && (doc.hooks.UserPromptSubmit === undefined || Array.isArray(doc.hooks.UserPromptSubmit)));
}

export function artifactWriteRefusal(
  spec: ClientSpec, paths: ResolvedClientPaths, configDir: string, mcpDoc: JsonObj, options?: AdvisorMcpSyncOptions,
): string | undefined {
  if (spec.supportsHooks && paths.hookConfigPath && paths.hookScriptPath) {
    if (!isSafeTargetDir(dirname(paths.hookScriptPath))) {
      return `Refused to write hook into unsafe directory ${dirname(paths.hookScriptPath)}`;
    }
    const desiredHookScript = buildNoticeHookScript(configDir, options?.execPath ?? process.execPath);
    if (managedFileState(readOwnedArtifacts(configDir), paths.hookScriptPath, desiredHookScript, "hook") === "foreign") {
      return `Refused to overwrite a hook script OpenCodex did not record writing in ${paths.hookScriptPath}`;
    }
    const hooksDoc = paths.hookConfigPath === paths.mcpConfigPath ? mcpDoc : readJsonObject(paths.hookConfigPath).doc;
    if (!hooksDoc || !validHookContainer(hooksDoc)) {
      return `Refused to overwrite invalid JSON hooks in ${paths.hookConfigPath}`;
    }
  }
  if (spec.supportsSkills && paths.skillPath) {
    if (!isSafeTargetDir(dirname(paths.skillPath))) {
      return `Refused to write skill into unsafe directory ${dirname(paths.skillPath)}`;
    }
    if (managedFileState(readOwnedArtifacts(configDir), paths.skillPath, ADVISOR_SKILL_CONTENT, "skill") === "foreign") {
      return `Refused to overwrite a skill file OpenCodex did not record writing in ${paths.skillPath}`;
    }
  }
}

function installArtifact(
  artifacts: OwnedArtifactRecords, clientId: string, path: string, desired: string, kind: "hook" | "skill",
): "changed" | "unchanged" | "unowned" {
  const state = managedFileState(artifacts, path, desired, kind);
  if (state !== "missing" && state !== "owned") return "unowned";
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const previous = readPlainTextFile(path);
  if (previous === desired) return "unchanged";
  atomicWriteFile(path, desired);
  if (typeof previous === "string") {
    adoptRewrittenFile(artifacts, clientId, path, contentSha256(previous), contentSha256(desired), kind);
  }
  return "changed";
}

export function mountHooksAndSkill(
  spec: ClientSpec,
  paths: ResolvedClientPaths,
  configDir: string,
  options?: AdvisorMcpSyncOptions,
): { changed: boolean; error?: string } {
  let changed = false;
  const artifacts = readOwnedArtifacts(configDir);
  const record: OwnedArtifacts = { ...(artifacts[spec.id] ?? {}) };
  if (spec.supportsHooks && paths.hookConfigPath && paths.hookScriptPath) {
    const desiredHookScript = buildNoticeHookScript(configDir, options?.execPath ?? process.execPath);
    const script = installArtifact(artifacts, spec.id, paths.hookScriptPath, desiredHookScript, "hook");
    if (script !== "unowned") {
      changed = script === "changed";
      chmodSync(paths.hookScriptPath, 0o755);
      record.hookScriptPath = resolve(paths.hookScriptPath);
      record.hookScriptSha256 = contentSha256(desiredHookScript);
      record.scriptHookConfigPath = resolve(paths.hookConfigPath);
    }

    const command = advisorHookCommand(paths.hookScriptPath);
    try {
      const read = readJsonObject(paths.hookConfigPath);
      if (read.parseError || !read.doc || !validHookContainer(read.doc)) throw new Error("Invalid UserPromptSubmit settings");
      const next = { ...read.doc };
      const hooks = isPlainObject(next.hooks) ? { ...next.hooks } : {};
      const existing = Array.isArray(hooks.UserPromptSubmit) ? [...hooks.UserPromptSubmit] : [];
      const { exact, other } = locateHookCommand(existing, command);
      const target = canonicalClientPath(paths.hookConfigPath);
      const recordedHere = Object.values(artifacts).some(owned => owned.command === command && !!owned.hookConfigPath
        && canonicalClientPath(owned.hookConfigPath) === target);
      if (exact.length === 0 && other === 0) {
        const group = advisorHookGroup(command);
        const source = read.text ?? "{}\n";
        const nextText = next.hooks === undefined
          ? setJsonMember(source, [], "hooks", { UserPromptSubmit: [group] })
          : hooks.UserPromptSubmit === undefined
            ? setJsonMember(source, ["hooks"], "UserPromptSubmit", [group])
            : setJsonMember(source, ["hooks", "UserPromptSubmit"], existing.length, group);
        hooks.UserPromptSubmit = [...existing, group];
        next.hooks = hooks;
        backupOnceBeforeEdit(configDir, spec.id, paths.hookConfigPath, read.text);
        mkdirSync(dirname(paths.hookConfigPath), { recursive: true, mode: 0o700 });
        const error = publishClientJson(configDir, paths.hookConfigPath, read.text, nextText, next,
          paths.sharedWithRouting && paths.hookConfigPath === paths.mcpConfigPath ? spec.id : undefined);
        changed = true;
        record.hookConfigPath = resolve(paths.hookConfigPath);
        record.command = command;
        if (error) {
          writeOwnedArtifacts(configDir, { ...artifacts, [spec.id]: record });
          return { changed, error };
        }
      } else if (exact.length === 1 && other === 0 && recordedHere) {
        record.hookConfigPath = resolve(paths.hookConfigPath);
        record.command = command;
      }
      // Otherwise the command is already registered by the user, or ambiguously: leave the file and the record alone.
    } catch (error) {
      // Keep the script receipt even if the client changed its hooks between the two writes.
      if (record.hookScriptPath) writeOwnedArtifacts(configDir, { ...artifacts, [spec.id]: record });
      return { changed, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (spec.supportsSkills && paths.skillPath) {
    const skill = installArtifact(artifacts, spec.id, paths.skillPath, ADVISOR_SKILL_CONTENT, "skill");
    if (skill !== "unowned") {
      changed ||= skill === "changed";
      record.skillPath = resolve(paths.skillPath);
      record.skillSha256 = contentSha256(ADVISOR_SKILL_CONTENT);
    }
  }
  const nextArtifacts = { ...artifacts, [spec.id]: record };
  if (JSON.stringify(nextArtifacts) !== JSON.stringify(readOwnedArtifacts(configDir))) writeOwnedArtifacts(configDir, nextArtifacts);
  return { changed };
}
