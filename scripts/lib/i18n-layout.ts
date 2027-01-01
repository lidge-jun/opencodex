import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const GUI_LOCALES = [
  "en",
  "de",
  "fr",
  "ko",
  "zh",
  "zh-TW",
  "ru",
  "ja",
  "tr",
  "vi",
  "pt",
  "es",
] as const;

export type GuiLocale = (typeof GUI_LOCALES)[number];
export const NON_ENGLISH_GUI_LOCALES: readonly Exclude<GuiLocale, "en">[] = GUI_LOCALES.filter(
  (loc): loc is Exclude<GuiLocale, "en"> => loc !== "en",
);

/** The name `<locale>.ts` exports its catalog under. */
export function localeExportName(locale: GuiLocale): string {
  return locale === "zh-TW" ? "zhTW" : locale;
}

export const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface TsModule {
  ScriptTarget: { Latest: number };
  ScriptKind: { TS: number; TSX: number };
  SyntaxKind: Record<string, number>;
  createSourceFile(fileName: string, sourceText: string, languageVersion: number, setParentNodes?: boolean, scriptKind?: number): TsSourceFile;
  forEachChild<T>(node: TsNode, cbNode: (node: TsNode) => T | undefined): T | undefined;
  isPropertyAssignment(node: TsNode): node is TsPropertyAssignment;
  isShorthandPropertyAssignment(node: TsNode): node is TsNode & { name: TsIdentifier };
  isSpreadAssignment(node: TsNode): node is TsSpreadAssignment;
  isStringLiteral(node: TsNode): node is TsStringLiteral;
  isNoSubstitutionTemplateLiteral(node: TsNode): node is TsNoSubstitutionTemplateLiteral;
  isStringLiteralLike(node: TsNode): node is TsStringLiteral | TsNoSubstitutionTemplateLiteral;
  isObjectLiteralExpression(node: TsNode): node is TsObjectLiteralExpression;
  isCallExpression(node: TsNode): node is TsCallExpression;
  isIdentifier(node: TsNode): node is TsIdentifier;
  isJsxText(node: TsNode): node is TsJsxText;
  isJsxAttribute(node: TsNode): node is TsJsxAttribute;
  isJsxElement(node: TsNode): node is TsJsxElement;
  isJsxSelfClosingElement(node: TsNode): node is TsJsxSelfClosingElement;
  isJsxOpeningElement(node: TsNode): node is TsJsxOpeningElement;
  isJsxExpression(node: TsNode): node is TsJsxExpression;
  isConditionalExpression(node: TsNode): node is TsConditionalExpression;
  isBinaryExpression(node: TsNode): node is TsBinaryExpression;
  isParenthesizedExpression(node: TsNode): node is TsParenthesizedExpression;
  isImportDeclaration(node: TsNode): boolean;
  isPropertyAccessExpression(node: TsNode): node is TsPropertyAccessExpression;
  isVariableDeclaration(node: TsNode): node is TsVariableDeclaration;
}

export interface TsNode {
  kind: number;
  parent?: TsNode;
  pos: number;
  end: number;
  getStart(sourceFile?: TsSourceFile): number;
  getSourceFile(): TsSourceFile;
}

export interface TsSourceFile extends TsNode {
  fileName: string;
  text: string;
  getLineAndCharacterOfPosition(pos: number): { line: number; character: number };
}

export interface TsIdentifier extends TsNode { text: string; }
export interface TsStringLiteral extends TsNode { text: string; }
export interface TsNoSubstitutionTemplateLiteral extends TsNode { text: string; }
export interface TsPropertyAssignment extends TsNode { name: TsNode; initializer: TsNode; }
export interface TsSpreadAssignment extends TsNode { expression: TsNode; }
export interface TsObjectLiteralExpression extends TsNode { properties: readonly TsNode[]; }
export interface TsCallExpression extends TsNode { expression: TsNode; arguments: readonly TsNode[]; }
export interface TsJsxText extends TsNode { text: string; containsOnlyTriviaWhiteSpaces: boolean; }
export interface TsJsxAttribute extends TsNode { name: TsNode; initializer?: TsNode; }
export interface TsJsxOpeningElement extends TsNode { tagName: TsNode; attributes: { properties: readonly TsNode[] }; }
export interface TsJsxSelfClosingElement extends TsNode { tagName: TsNode; attributes: { properties: readonly TsNode[] }; }
export interface TsJsxElement extends TsNode { openingElement: TsJsxOpeningElement; }
export interface TsJsxExpression extends TsNode { expression?: TsNode; }
export interface TsConditionalExpression extends TsNode { whenTrue: TsNode; whenFalse: TsNode; }
export interface TsBinaryExpression extends TsNode { left: TsNode; right: TsNode; }
export interface TsParenthesizedExpression extends TsNode { expression: TsNode; }
export interface TsPropertyAccessExpression extends TsNode { expression: TsNode; name: TsIdentifier; }
export interface TsVariableDeclaration extends TsNode { name: TsNode; initializer?: TsNode; }

let cachedTs: TsModule | null = null;

/**
 * Load the JS TypeScript compiler API from `gui/node_modules/typescript` (v6.x),
 * because the root workspace uses native `typescript@7` without a JS AST API.
 */
export function loadTypeScript(repoRoot = DEFAULT_REPO_ROOT): TsModule {
  if (cachedTs) return cachedTs;
  const candidates = [
    join(repoRoot, "gui", "package.json"),
    join(DEFAULT_REPO_ROOT, "gui", "package.json"),
    join(repoRoot, "package.json"),
  ];
  for (const pkgPath of candidates) {
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      const mod = req("typescript") as Partial<TsModule>;
      if (typeof mod.createSourceFile === "function") {
        cachedTs = mod as TsModule;
        return cachedTs;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error("Could not load TypeScript compiler API from gui/node_modules/typescript.");
}

export function normalizeRel(repoRoot: string, absPath: string): string {
  return relative(repoRoot, absPath).split("\\").join("/");
}

export function walkFiles(
  dir: string,
  predicate: (absPath: string) => boolean,
  skipDirs: ReadonlySet<string> = new Set(["node_modules", "dist", ".git"]),
): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  const visit = (current: string) => {
    for (const entry of readdirSync(current)) {
      if (skipDirs.has(entry)) continue;
      const full = join(current, entry);
      const st = statSync(full);
      if (st.isDirectory()) visit(full);
      else if (predicate(full)) out.push(full);
    }
  };
  visit(dir);
  return out.sort();
}

/** Extract sorted placeholder multiset: `{foo}`, `{{foo}}`, `%s`, `%d`, `%f`. */
export function extractPlaceholders(value: string): string[] {
  const found: string[] = [];
  for (const m of value.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}|\{([a-zA-Z0-9_]+)\}|%([sdf])/g)) {
    if (m[1]) found.push(`{{${m[1]}}}`);
    else if (m[2]) found.push(`{${m[2]}}`);
    else if (m[3]) found.push(`%${m[3]}`);
  }
  return found.sort();
}

/**
 * Shared cognate, brand, proper-noun, and technical-token allowlist used uniformly across
 * all non-English locales (zero per-language hack tables).
 */
export const SHARED_UNTRANSLATABLE_VALUES: ReadonlySet<string> = new Set([
  // Product, vendor, client, model-family, and OS proper nouns
  "Anthropic",
  "Anthropic · Pool 2",
  "OpenAI",
  "Claude",
  "Claude Code",
  "Claude Desktop",
  "Codex",
  "Codex CLI",
  "Codex App",
  "GitHub",
  "GitHub Copilot",
  "GitHub Copilot CLI",
  "Gemini CLI",
  "Google",
  "Gemini",
  "Antigravity",
  "Argon",
  "Grok",
  "Grok Build",
  "Kiro",
  "Kiro CLI",
  "Builder ID",
  "Cursor",
  "OpenCode",
  "OpenCodex",
  "Pi",
  "OMP",
  "Hermes",
  "OpenClaw",
  "gjc",
  "DSH",
  "DSH TUI",
  "DeepSeek",
  "DeepSeek Harness (DSH)",
  "ZCode",
  "Aside",
  "Raycast",
  "omo",
  "omo (LazyCodex)",
  "Qoder",
  "Qoder CN",
  "Cline CLI",
  "Kilo",
  "Factory Droid",
  "GentleShell",
  "Gentle Shell",
  "Kimi CLI",
  "Kimi Code",
  "MCode",
  "MiniMax Code",
  "Prime CLI",
  "Prime Agent",
  "Command Code",
  "Command Code - Auth",
  "Command Code - OAuth",
  "Command Code - API",
  "Orca",
  "OrcaRouter",
  "OrcaRouter - API",
  "OrcaRouter - Auth",
  "Volcengine Ark",
  "Volcengine Ark Coding Plan",
  "Volcengine Ark Agent Plan",
  "WorkBuddy (CN)",
  "WorkBuddy AI",
  "T3 Code",
  "GOAT",
  "TypeSafe",
  "AWS IAM Identity Center",
  "Windows PowerShell",
  "macOS",
  "Windows",
  "Linux",
  "Node.js",
  "Opus",
  "Fable",
  "Haiku",
  "Sonnet",
  "Gemini / Claude / GPT",
  "Claude / GPT",
  "Claude & GPT",
  "Claude ON",
  "Claude OFF",
  "Codex Auth",
  "Cursor Private Inference",
  "macOS Keychain",
  "Remote Link",
  "npm (global)",
  "Tailscale",
  "Docker",
  // Wire protocols, endpoints, headers, technical acronyms, and canonical benchmark metrics
  "Chat",
  "Responses",
  "Messages",
  "Chat Completions",
  "Chat API",
  "Models API",
  "Gemini API",
  "Responses API",
  "Messages API",
  "Chat Completions API",
  "CLI · Desktop · IDE",
  "Authorization: Bearer",
  "Pass@1",
  "Coding Agent Index",
  "Intelligence Index",
  "Arena Elo",
  "OAuth",
  "API",
  "API Key",
  "Base URL",
  "Bearer",
  "IR",
  "ID",
  "TTFT",
  "JEV",
  "RPM",
  "OK",
  "ON",
  "OFF",
  "HTTP",
  "HTTPS",
  "JSON",
  "SSE",
  "TLS",
  "SSH",
  "URL",
  "MCP",
  "ACP",
  "ACP / SDK",
  "CLI",
  "GUI",
  "ArrayBuffers",
  "Private Inference",
  "CODEX_HOME",
  "AGENTS.md",
  // Compact international technical tokens & true cross-locale single-word cognates
  "Error",
  "Total",
  "Normal",
  "Original",
  "Local",
  "General",
  "Alias",
  "Ultra",
  "Max",
  "Minimal",
  "Zoom",
  "no",
  "No",
  "Auto",
  "auto",
  "Manual",
  "Plan",
  "Pool",
  "Direct",
  "Home",
  "Child",
  "Hub",
  "Proxy",
  "Backend",
  "Combos",
  "Combo",
  "Round-robin",
  "Suite",
  "Fallback",
  "Model",
  "Models",
  "Mode",
  "Port",
  "Code",
  "Status",
  "Version",
  "Tokens",
  "tokens",
  "Cloud",
  "Score",
  "Source",
  "Type",
  "Note",
  "Notes",
  "Actions",
  "Sections",
  "Sessions",
  "Prompt",
  "Plugins",
  "Clients",
  "Instructions",
  "Conversation",
  "Exclusions",
  "Maintenance",
  "Compression",
  "Consolidation",
  "Verdict",
  "Verdicts",
  "Observations",
  "Requests",
  "Efforts",
  "Budgets",
  "Budget",
  "Active",
  "Shim",
  "Preset",
  "External",
  "Schema",
  "Endpoint",
  "Provider",
  "Providers",
  "Logs",
  "Info",
  "Debug",
  "Default",
  "Fast",
  "Token",
  "Quota",
  "Latency",
  "Cache",
  "Profile",
  "Name",
  "Format",
  "Role",
  "Limit",
  "Region",
  "Option",
  "Options",
  "Detail",
  "Details",
  "System",
  "Global",
  "Standard",
  "Hybrid",
  "Strict",
  "Medium",
  "Context",
  "Compact",
  "Filter",
  "Export",
  "Import",
  "Reset",
  "Retry",
  "Update",
  "Test",
  "Start",
  "Stop",
  "Sync",
  "Host",
  "Path",
  "File",
  "Files",
  "List",
  "Grid",
  "Table",
  "Chart",
  "Line",
  "Bar",
  "Top",
  "All",
  "Min",
  "Avg",
  "Sum",
  "P50",
  "P95",
  "P99",
  "Frontend",
  "Terminal",
  "Intelligence",
  "Versions",
  "Platform",
  "Optional",
  "Live",
  "Client",
  "Stream",
  "App",
  "Apps",
  "Handle",
  "Checklist",
  "Maximum",
  "Message",
  "Aggregation",
  "Failover",
  "Backup",
  "Route",
  "Timeout",
  "Updates",
  "Computer",
  "Tools",
  "Legacy",
  "Memory",
  "Sponsor",
  "Online",
  "Offline",
  "Adapter",
  "Login",
  "Injection",
  "Frontier",
  "Harness",
  "model",
  "effort",
  "base",
  "rev",
  "Req.",
  "tok/s",
  "≥ 50 tok/s",
  "15–< 50 tok/s",
  "< 15 tok/s",
  "Tokens (30d)",
  "{tokens} tokens",
  "{bytes} bytes",
  "{count} req / {errors} err",
  "{active}/{total} visible",
  "Manual: {mode}",
  " · local",
  "arena {total}",
  "Budget {used} / {limit}",
  "Budget {used} / {limit} tokens",
  "codex-work, codex-alt, team...",
  "1M",
  "200k",
  "v1",
  "v2",
  "p50",
  "p95",
  "p99",
  "I · {model}",
  "/{value}",
  "d",
  "h",
  "m",
  "s",
  "/h",
]);

/**
 * Return true when an English value is structurally non-translatable (pure punctuation/numbers/
 * placeholders, unit abbreviations, URLs, model IDs, env vars, CLI commands, or in the shared
 * brand/cognate set).
 */
export function isSharedUntranslatableValue(enValue: string): boolean {
  const trimmed = enValue.trim();
  if (!trimmed) return true;
  if (SHARED_UNTRANSLATABLE_VALUES.has(enValue) || SHARED_UNTRANSLATABLE_VALUES.has(trimmed)) {
    return true;
  }

  // Strip placeholders ({foo}, {{foo}}, %s, %d) and check whether any letters remain.
  const withoutPlaceholders = trimmed
    .replace(/\{\{[a-zA-Z0-9_]+\}\}|\{[a-zA-Z0-9_]+\}|%[sdf]/g, " ")
    .trim();
  if (!/\p{L}/u.test(withoutPlaceholders)) return true;

  // Compact single-letter/unit templates like "{n}m", "{n}h", "{n}d", "{value}s", "5h", "24h", "30d", "A–Z", "Z–A"
  if (/^(?:\d+)?[a-zA-Z]$/.test(withoutPlaceholders)) return true;
  if (/^[A-Z]\s*[–-]\s*[A-Z]$/.test(withoutPlaceholders)) return true;
  if (/^\d+[kKmMgGtT]$/.test(withoutPlaceholders)) return true;
  if (/^(?:[pP]\d+|v\d+(?:\.\d+)*|\d+[dhms])$/.test(withoutPlaceholders)) return true;

  // URLs, paths, filenames, env vars, CLI commands, model IDs
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^\/[\w./?=&%-]+$/.test(trimmed)) return true;
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed)) return true;
  if (/^(?:ocx|codex|npm|bun|curl)\s+/.test(trimmed)) return true;
  if (/^[a-z0-9]+(?:-[a-z0-9.]+)+$/i.test(trimmed) && /\d/.test(trimmed)) return true;
  if (/^[\w-]+(?:\.[\w-]+)+$/.test(trimmed)) return true;

  return false;
}
