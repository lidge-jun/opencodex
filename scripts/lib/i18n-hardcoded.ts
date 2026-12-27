import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_REPO_ROOT,
  loadTypeScript,
  normalizeRel,
  walkFiles,
  type TsNode,
  type TsSourceFile,
} from "./i18n-layout";
import { isBrandOrModelLiteral, isTechnicalLiteral } from "../../gui/.eslint/i18n-allowlist";

export const HARDCODED_BASELINE_REL = "tests/fixtures/i18n-hardcoded-baseline.json";

export interface HardcodedFinding {
  file: string;
  line: number;
  column: number;
  kind: "jsx-text" | "jsx-expr" | "ui-prop";
  prop?: string;
  snippet: string;
}

export interface HardcodedBaseline {
  version: 1;
  files: Record<string, number>;
}

export interface HardcodedCheckResult {
  findings: HardcodedFinding[];
  countsByFile: Record<string, number>;
  regressions: Array<{
    file: string;
    baseline: number;
    actual: number;
    samples: HardcodedFinding[];
  }>;
  shrankFiles: Array<{ file: string; baseline: number; actual: number }>;
  scannedFiles: number;
}

const LETTER_PATTERN =
  /[A-Za-zÀ-ÖØ-öø-ÿ\u0100-\u024F\u1E00-\u1EFF\u0400-\u04FF\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;

const HTML_ENTITY_PATTERN = /&(?:#\d+|#x[0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]+);/g;

const UI_STRING_PROPS = new Set([
  "title",
  "placeholder",
  "aria-label",
  "aria-description",
  "aria-roledescription",
  "label",
  "description",
  "alt",
]);

const SKIP_TAGS = new Set(["pre", "code", "samp", "kbd", "Trans", "style", "script"]);

const NON_UI_ATTRS = new Set([
  "className",
  "class",
  "style",
  "id",
  "key",
  "htmlFor",
  "for",
  "type",
  "name",
  "href",
  "src",
  "srcSet",
  "rel",
  "target",
  "method",
  "tabIndex",
  "role",
  "width",
  "height",
  "viewBox",
  "fill",
  "stroke",
  "d",
  "path",
  "xmlns",
  "strokeLinecap",
  "strokeLinejoin",
  "preserveAspectRatio",
  "autoComplete",
  "inputMode",
  "placement",
  "variant",
  "size",
  "tone",
  "align",
  "dir",
  "lang",
  "k",
  "cmd",
]);

const SKIPPED_GUI_FILES = new Set([
  "gui/src/api.ts",
  "gui/src/icons.tsx",
  "gui/src/provider-icons.ts",
  "gui/src/status-codes.ts",
]);

function isAllowedUiLiteral(raw: string): boolean {
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return true;
  const cleaned = trimmed.replace(HTML_ENTITY_PATTERN, "").trim();
  if (!cleaned || !LETTER_PATTERN.test(cleaned)) return true;
  if (isTechnicalLiteral(cleaned)) return true;
  if (isBrandOrModelLiteral(cleaned)) return true;
  // Single-letter or pure-symbol technical labels (e.g., "x", "K", "M", "B", "T", "ms")
  if (/^[A-Za-z]$/.test(cleaned)) return true;
  return false;
}

function snippetOf(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length <= 64 ? flat : `${flat.slice(0, 63)}…`;
}

export function scanFileForHardcodedUiText(
  repoRoot: string,
  absPath: string,
): HardcodedFinding[] {
  const ts = loadTypeScript(repoRoot);
  const rel = normalizeRel(repoRoot, absPath);
  const text = readFileSync(absPath, "utf8");
  const isTsx = absPath.endsWith(".tsx");
  if (!isTsx) return [];

  const sf = ts.createSourceFile(absPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX) as TsSourceFile;
  const findings: HardcodedFinding[] = [];

  const insideSkippedContext = (node: TsNode): boolean => {
    let cur: TsNode | undefined = node.parent;
    while (cur) {
      if (ts.isJsxElement(cur)) {
        const tag = cur.openingElement.tagName;
        if (ts.isIdentifier(tag) && SKIP_TAGS.has(tag.text)) return true;
      }
      if (ts.isJsxSelfClosingElement(cur)) {
        const tag = cur.tagName;
        if (ts.isIdentifier(tag) && SKIP_TAGS.has(tag.text)) return true;
      }
      if (ts.isCallExpression(cur)) {
        const callee = cur.expression;
        if (ts.isIdentifier(callee) && (callee.text === "t" || callee.text === "classNames" || callee.text === "clsx")) {
          return true;
        }
      }
      cur = cur.parent;
    }
    return false;
  };

  const record = (node: TsNode, value: string, kind: HardcodedFinding["kind"], prop?: string) => {
    if (isAllowedUiLiteral(value)) return;
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    findings.push({
      file: rel,
      line: pos.line + 1,
      column: pos.character + 1,
      kind,
      ...(prop ? { prop } : {}),
      snippet: snippetOf(value),
    });
  };

  const inspectExprForStrings = (expr: TsNode, kind: HardcodedFinding["kind"], prop?: string) => {
    if (ts.isParenthesizedExpression(expr)) {
      inspectExprForStrings(expr.expression, kind, prop);
      return;
    }
    if (ts.isStringLiteralLike(expr)) {
      record(expr, expr.text, kind, prop);
      return;
    }
    if (ts.isConditionalExpression(expr)) {
      inspectExprForStrings(expr.whenTrue, kind, prop);
      inspectExprForStrings(expr.whenFalse, kind, prop);
      return;
    }
    if (ts.isBinaryExpression(expr)) {
      // Only inspect right-hand side of `cond && "Hardcoded"` / `val ?? "Fallback"`
      inspectExprForStrings(expr.right, kind, prop);
    }
  };

  const visit = (node: TsNode): void => {
    if (ts.isJsxText(node)) {
      if (!node.containsOnlyTriviaWhiteSpaces && !insideSkippedContext(node)) {
        record(node, node.text, "jsx-text");
      }
      return;
    }

    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      const attrName = node.name.text;
      if (NON_UI_ATTRS.has(attrName) || attrName.startsWith("data-")) return;
      if (UI_STRING_PROPS.has(attrName) && node.initializer && !insideSkippedContext(node)) {
        if (ts.isStringLiteral(node.initializer)) {
          record(node.initializer, node.initializer.text, "ui-prop", attrName);
        } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          inspectExprForStrings(node.initializer.expression, "ui-prop", attrName);
        }
        return;
      }
      return;
    }

    if (ts.isJsxExpression(node) && node.expression) {
      // Only inspect direct JSX children expressions (not JSXAttribute initializers, handled above)
      if (node.parent && !ts.isJsxAttribute(node.parent) && !insideSkippedContext(node)) {
        if (ts.isStringLiteralLike(node.expression)) {
          record(node.expression, node.expression.text, "jsx-expr");
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return findings;
}

export function readHardcodedBaseline(repoRoot = DEFAULT_REPO_ROOT): HardcodedBaseline {
  const abs = join(repoRoot, HARDCODED_BASELINE_REL);
  if (!existsSync(abs)) return { version: 1, files: {} };
  const parsed = JSON.parse(readFileSync(abs, "utf8")) as HardcodedBaseline;
  return {
    version: 1,
    files: parsed?.files && typeof parsed.files === "object" ? parsed.files : {},
  };
}

export function isInScannedScope(relPath: string, includeClassic: boolean): boolean {
  if (relPath.startsWith("gui/src/")) return true;
  if (includeClassic && relPath.startsWith("gui/classic/src/")) return true;
  return false;
}

export function writeShrunkHardcodedBaseline(
  repoRoot: string,
  countsByFile: Record<string, number>,
  options: { initializeIfMissing?: boolean; includeClassic?: boolean } = {},
): HardcodedBaseline {
  const abs = join(repoRoot, HARDCODED_BASELINE_REL);
  const exists = existsSync(abs);
  const current = exists ? readHardcodedBaseline(repoRoot) : { version: 1 as const, files: {} };
  const includeClassic = Boolean(options.includeClassic);
  const nextFiles: Record<string, number> = {};

  if (!exists && options.initializeIfMissing) {
    for (const file of Object.keys(countsByFile).sort()) {
      const count = countsByFile[file]!;
      if (count > 0) nextFiles[file] = count;
    }
  } else {
    for (const file of Object.keys(current.files).sort()) {
      const prev = current.files[file]!;
      if (!isInScannedScope(file, includeClassic)) {
        if (prev > 0) nextFiles[file] = prev;
        continue;
      }
      const actual = countsByFile[file] ?? 0;
      const capped = Math.min(prev, actual);
      if (capped > 0) nextFiles[file] = capped;
    }
  }

  const next: HardcodedBaseline = { version: 1, files: nextFiles };
  writeFileSync(abs, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return next;
}

export function runHardcodedUiChecks(
  repoRoot = DEFAULT_REPO_ROOT,
  options: { includeClassic?: boolean; baseline?: HardcodedBaseline } = {},
): HardcodedCheckResult {
  const roots = [join(repoRoot, "gui/src")];
  if (options.includeClassic) roots.push(join(repoRoot, "gui/classic/src"));

  const files: string[] = [];
  for (const root of roots) {
    for (const abs of walkFiles(root, p => p.endsWith(".tsx"))) {
      const rel = normalizeRel(repoRoot, abs);
      if (rel.startsWith("gui/src/i18n/") || rel.startsWith("gui/classic/src/i18n/")) continue;
      if (rel.endsWith(".test.tsx")) continue;
      if (SKIPPED_GUI_FILES.has(rel)) continue;
      files.push(abs);
    }
  }

  const findings: HardcodedFinding[] = [];
  const countsByFile: Record<string, number> = {};
  for (const abs of files) {
    const rel = normalizeRel(repoRoot, abs);
    const hits = scanFileForHardcodedUiText(repoRoot, abs);
    if (hits.length > 0) {
      countsByFile[rel] = hits.length;
      findings.push(...hits);
    }
  }

  const baseline = options.baseline ?? readHardcodedBaseline(repoRoot);
  const regressions: HardcodedCheckResult["regressions"] = [];
  const shrankFiles: HardcodedCheckResult["shrankFiles"] = [];

  for (const [file, actual] of Object.entries(countsByFile).sort(([a], [b]) => a.localeCompare(b))) {
    const cap = baseline.files[file] ?? 0;
    if (actual > cap) {
      regressions.push({
        file,
        baseline: cap,
        actual,
        samples: findings.filter(f => f.file === file),
      });
    } else if (actual < cap) {
      shrankFiles.push({ file, baseline: cap, actual });
    }
  }
  const includeClassic = Boolean(options.includeClassic);
  for (const [file, cap] of Object.entries(baseline.files).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isInScannedScope(file, includeClassic)) continue;
    if (!(file in countsByFile) && cap > 0) {
      shrankFiles.push({ file, baseline: cap, actual: 0 });
    }
  }

  return {
    findings,
    countsByFile,
    regressions,
    shrankFiles,
    scannedFiles: files.length,
  };
}
