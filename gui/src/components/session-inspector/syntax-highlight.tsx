import type { ReactNode } from "react";

type TokenKind =
  | "plain"
  | "kw"
  | "str"
  | "num"
  | "cmt"
  | "fn"
  | "type"
  | "prop"
  | "bool"
  | "op"
  | "punc"
  | "tag"
  | "attr"
  | "add"
  | "del";

interface HighlightToken {
  kind: TokenKind;
  text: string;
}

const MAX_HIGHLIGHT_CHARS = 80_000;

type LangFamily = "json" | "code" | "python" | "shell" | "yaml" | "xml" | "diff" | "sql" | "css";

const JS_LIKE_KEYWORDS = new Set([
  "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "declare", "default", "delete", "do", "else", "enum", "export", "extends",
  "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "infer",
  "instanceof", "interface", "is", "keyof", "let", "module", "namespace", "new", "of",
  "override", "package", "private", "protected", "public", "readonly", "return", "satisfies",
  "set", "static", "super", "switch", "this", "throw", "try", "type", "typeof", "using",
  "var", "void", "while", "with", "yield",
  // Go / Rust / C-like extras
  "fn", "pub", "mut", "impl", "struct", "trait", "match", "use", "mod", "crate", "where",
  "func", "go", "defer", "chan", "select", "range", "map", "int", "float", "double", "char",
  "bool", "string", "auto", "extern", "sizeof", "typedef", "union", "virtual", "final",
]);

const PYTHON_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
  "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda",
  "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

const SHELL_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case",
  "esac", "function", "return", "export", "local", "unset", "readonly", "exit", "set", "echo",
  "printf", "cd", "pwd", "ls", "git", "bun", "npm", "npx", "node", "python", "uv", "curl",
  "grep", "rg", "sed", "awk", "cat", "head", "tail", "find", "xargs", "sudo", "rm", "cp", "mv",
  "mkdir", "chmod", "chown", "param", "foreach", "try", "catch", "finally", "throw",
]);

const SQL_KEYWORDS = new Set([
  "select", "from", "where", "join", "left", "right", "inner", "outer", "full", "on", "as",
  "group", "by", "order", "having", "limit", "offset", "insert", "into", "values", "update",
  "set", "delete", "create", "alter", "drop", "table", "index", "view", "with", "union", "all",
  "distinct", "case", "when", "then", "else", "end", "and", "or", "not", "in", "is", "like",
  "between", "exists", "asc", "desc", "primary", "key", "foreign", "references", "default",
]);

const BOOLEANS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity", "True", "False", "None", "nil"]);

export function normalizeHighlightLang(lang?: string): string | undefined {
  if (!lang) return undefined;
  const cleaned = lang.trim().toLowerCase().split(/[\s,{]/)[0] ?? "";
  return cleaned || undefined;
}

function resolveFamily(lang: string | undefined, code: string): LangFamily {
  switch (lang) {
    case "json":
    case "jsonc":
    case "jsonl":
      return "json";
    case "py":
    case "python":
      return "python";
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
    case "console":
    case "ps1":
    case "pwsh":
    case "powershell":
    case "cmd":
    case "bat":
      return "shell";
    case "yml":
    case "yaml":
    case "toml":
    case "ini":
      return "yaml";
    case "xml":
    case "html":
    case "htm":
    case "svg":
      return "xml";
    case "diff":
    case "patch":
      return "diff";
    case "sql":
      return "sql";
    case "css":
    case "scss":
    case "less":
      return "css";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "ts":
    case "tsx":
    case "mts":
    case "javascript":
    case "typescript":
    case "rust":
    case "rs":
    case "go":
    case "java":
    case "c":
    case "cpp":
    case "cc":
    case "h":
    case "hpp":
    case "cs":
    case "csharp":
    case "swift":
    case "kotlin":
    case "kt":
    case "php":
    case "ruby":
    case "rb":
      return "code";
    default:
      break;
  }

  // Light heuristic when fence omits a language tag
  const trimmed = code.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    if (/"[^"\n]+"\s*:/.test(trimmed)) return "json";
  }
  if (/^@@\s+-\d+/m.test(trimmed) || (/^---\s+/m.test(trimmed) && /^\+\+\+\s+/m.test(trimmed))) {
    return "diff";
  }
  if (/^<[a-zA-Z][\w:-]*[\s>]/.test(trimmed) && /<\/[a-zA-Z][\w:-]*>\s*$/.test(trimmed)) {
    return "xml";
  }
  if (/^\s*(?:def |class |import |from .+ import )/m.test(trimmed)) {
    return "python";
  }
  if (/^\s*(?:\$\s+|#!\/bin\/|export\s+\w+=)/m.test(trimmed)) {
    return "shell";
  }
  return "code";
}

function pushMerged(out: HighlightToken[], kind: TokenKind, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}

function readQuotedString(src: string, start: number, quote: string, multiline: boolean): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    if (!multiline && ch === "\n") return i;
    i++;
  }
  return src.length;
}

function tokenizeDiff(src: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const lines = src.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const suffix = idx < lines.length - 1 ? "\n" : "";
    if (line.startsWith("@@")) {
      pushMerged(out, "kw", line + suffix);
    } else if (line.startsWith("+++") || line.startsWith("---")) {
      pushMerged(out, "type", line + suffix);
    } else if (line.startsWith("+")) {
      pushMerged(out, "add", line + suffix);
    } else if (line.startsWith("-")) {
      pushMerged(out, "del", line + suffix);
    } else {
      pushMerged(out, "plain", line + suffix);
    }
  }
  return out;
}

function tokenizeJson(src: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '"') {
      const end = readQuotedString(src, i, '"', false);
      let look = end;
      while (look < src.length && (src[look] === " " || src[look] === "\t")) look++;
      const isKey = src[look] === ":";
      pushMerged(out, isKey ? "prop" : "str", src.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      pushMerged(out, "cmt", src.slice(i, end));
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(src[i + 1] ?? ""))) {
      const match = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (match) {
        pushMerged(out, "num", match[0]);
        i += match[0].length;
        continue;
      }
    }
    if (/[a-zA-Z]/.test(ch)) {
      const match = /^[a-zA-Z_]+/.exec(src.slice(i));
      if (match) {
        pushMerged(out, BOOLEANS.has(match[0]) ? "bool" : "plain", match[0]);
        i += match[0].length;
        continue;
      }
    }
    if ("{}[]:,".includes(ch)) {
      pushMerged(out, "punc", ch);
      i++;
      continue;
    }
    pushMerged(out, "plain", ch);
    i++;
  }
  return out;
}

function tokenizeXml(src: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  let i = 0;
  while (i < src.length) {
    if (src.startsWith("<!--", i)) {
      const close = src.indexOf("-->", i + 4);
      const end = close === -1 ? src.length : close + 3;
      pushMerged(out, "cmt", src.slice(i, end));
      i = end;
      continue;
    }
    if (src[i] === "<") {
      const tagMatch = /^<\/?([a-zA-Z][\w:.-]*)/.exec(src.slice(i));
      if (tagMatch) {
        const isClose = src[i + 1] === "/";
        pushMerged(out, "punc", isClose ? "</" : "<");
        pushMerged(out, "tag", tagMatch[1]!);
        i += tagMatch[0].length;
        // Read attributes until >
        while (i < src.length) {
          const ch = src[i]!;
          if (ch === ">" || (ch === "/" && src[i + 1] === ">")) {
            const bracket = ch === "/" ? "/>" : ">";
            pushMerged(out, "punc", bracket);
            i += bracket.length;
            break;
          }
          if (/\s/.test(ch)) {
            pushMerged(out, "plain", ch);
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            const end = readQuotedString(src, i, ch, true);
            pushMerged(out, "str", src.slice(i, end));
            i = end;
            continue;
          }
          if (ch === "=") {
            pushMerged(out, "op", "=");
            i++;
            continue;
          }
          const attrMatch = /^[a-zA-Z_][\w:.-]*/.exec(src.slice(i));
          if (attrMatch) {
            pushMerged(out, "attr", attrMatch[0]);
            i += attrMatch[0].length;
            continue;
          }
          pushMerged(out, "plain", ch);
          i++;
        }
        continue;
      }
    }
    pushMerged(out, "plain", src[i]!);
    i++;
  }
  return out;
}

function tokenizeYaml(src: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const lines = src.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const suffix = idx < lines.length - 1 ? "\n" : "";
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) {
      pushMerged(out, "cmt", line + suffix);
      continue;
    }
    if (/^\[[^\]]+\]\s*$/.test(trimmed)) {
      pushMerged(out, "type", line + suffix);
      continue;
    }
    const kv = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*[:=]\s*)(.*)$/.exec(line);
    if (kv) {
      pushMerged(out, "punc", kv[1]!);
      pushMerged(out, "prop", kv[2]!);
      pushMerged(out, "punc", kv[3]!);
      const val = kv[4]!;
      const valTrim = val.trim();
      if (!valTrim) {
        pushMerged(out, "plain", val);
      } else if ((valTrim.startsWith('"') && valTrim.endsWith('"')) || (valTrim.startsWith("'") && valTrim.endsWith("'"))) {
        pushMerged(out, "str", val);
      } else if (BOOLEANS.has(valTrim)) {
        pushMerged(out, "bool", val);
      } else if (/^-?\d+(?:\.\d+)?$/.test(valTrim)) {
        pushMerged(out, "num", val);
      } else {
        pushMerged(out, "str", val);
      }
      pushMerged(out, "plain", suffix);
      continue;
    }
    pushMerged(out, "plain", line + suffix);
  }
  return out;
}

function tokenizeShell(src: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  let i = 0;
  let atCommandStart = true;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\n") {
      pushMerged(out, "plain", ch);
      atCommandStart = true;
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(src[i - 1]!))) {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      pushMerged(out, "cmt", src.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = readQuotedString(src, i, ch, true);
      pushMerged(out, "str", src.slice(i, end));
      atCommandStart = false;
      i = end;
      continue;
    }
    if (ch === "$") {
      const v = /^\$(?:\{[^}\n]+\}|[A-Za-z_][\w:]*|[0-9@*?#!-])/.exec(src.slice(i));
      if (v) {
        pushMerged(out, "prop", v[0]);
        atCommandStart = false;
        i += v[0].length;
        continue;
      }
    }
    if ("|&;".includes(ch)) {
      const op = /^(?:\|\||&&|[|&;])/.exec(src.slice(i))![0];
      pushMerged(out, "op", op);
      atCommandStart = true;
      i += op.length;
      continue;
    }
    if (ch === "-" && (i === 0 || /\s/.test(src[i - 1]!))) {
      const flag = /^--?[A-Za-z0-9][A-Za-z0-9_-]*/.exec(src.slice(i));
      if (flag) {
        pushMerged(out, "attr", flag[0]);
        atCommandStart = false;
        i += flag[0].length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const word = /^[A-Za-z_][\w.-]*/.exec(src.slice(i))![0];
      if (SHELL_KEYWORDS.has(word.toLowerCase()) || atCommandStart) {
        pushMerged(out, SHELL_KEYWORDS.has(word.toLowerCase()) ? "kw" : "fn", word);
      } else {
        pushMerged(out, "plain", word);
      }
      atCommandStart = false;
      i += word.length;
      continue;
    }
    if (!/\s/.test(ch)) atCommandStart = false;
    pushMerged(out, "plain", ch);
    i++;
  }
  return out;
}

function tokenizeGenericCode(src: string, family: "code" | "python" | "sql" | "css"): HighlightToken[] {
  const out: HighlightToken[] = [];
  const keywords = family === "python" ? PYTHON_KEYWORDS : family === "sql" ? SQL_KEYWORDS : JS_LIKE_KEYWORDS;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    // Comments
    if ((family === "python" && ch === "#")
      || (family === "sql" && ch === "-" && src[i + 1] === "-")
      || (family !== "python" && ch === "/" && src[i + 1] === "/")) {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      pushMerged(out, "cmt", src.slice(i, end));
      i = end;
      continue;
    }
    if (family !== "python" && ch === "/" && src[i + 1] === "*") {
      const close = src.indexOf("*/", i + 2);
      const end = close === -1 ? src.length : close + 2;
      pushMerged(out, "cmt", src.slice(i, end));
      i = end;
      continue;
    }
    // Triple-quoted strings (Python)
    if (family === "python" && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      const triple = src.slice(i, i + 3);
      const close = src.indexOf(triple, i + 3);
      const end = close === -1 ? src.length : close + 3;
      pushMerged(out, "str", src.slice(i, end));
      i = end;
      continue;
    }
    // Strings
    if (ch === '"' || ch === "'" || (family === "code" && ch === "`")) {
      const end = readQuotedString(src, i, ch, ch === "`");
      pushMerged(out, "str", src.slice(i, end));
      i = end;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      const num = /^(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?)/.exec(src.slice(i));
      if (num) {
        pushMerged(out, "num", num[0]);
        i += num[0].length;
        continue;
      }
    }
    // Identifiers / keywords / functions / types / properties
    if (/[A-Za-z_$@]/.test(ch)) {
      const id = /^[A-Za-z_$@][\w$-]*/.exec(src.slice(i))![0];
      const prevNonSpace = i > 0 ? src[i - 1] : "";
      const nextChar = src[i + id.length] ?? "";
      const lower = id.toLowerCase();

      if (family === "css" && nextChar === ":") {
        pushMerged(out, "prop", id);
      } else if (id.startsWith("@")) {
        pushMerged(out, "kw", id);
      } else if (BOOLEANS.has(id)) {
        pushMerged(out, "bool", id);
      } else if (family === "sql" ? keywords.has(lower) : keywords.has(id)) {
        pushMerged(out, "kw", id);
      } else if (nextChar === "(") {
        pushMerged(out, "fn", id);
      } else if (prevNonSpace === ".") {
        pushMerged(out, "prop", id);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(id) && /[a-z]/.test(id)) {
        pushMerged(out, "type", id);
      } else {
        pushMerged(out, "plain", id);
      }
      i += id.length;
      continue;
    }
    if ("{}[]().,;:".includes(ch)) {
      pushMerged(out, "punc", ch);
      i++;
      continue;
    }
    if ("=+-*/%<>!&|?:~^".includes(ch)) {
      pushMerged(out, "op", ch);
      i++;
      continue;
    }
    pushMerged(out, "plain", ch);
    i++;
  }
  return out;
}

export function highlightCode(code: string, lang?: string): ReactNode {
  if (!code) return code;
  const normalized = normalizeHighlightLang(lang);
  const family = resolveFamily(normalized, code);

  const head = code.length > MAX_HIGHLIGHT_CHARS ? code.slice(0, MAX_HIGHLIGHT_CHARS) : code;
  const tail = code.length > MAX_HIGHLIGHT_CHARS ? code.slice(MAX_HIGHLIGHT_CHARS) : "";

  let tokens: HighlightToken[];
  if (family === "json") tokens = tokenizeJson(head);
  else if (family === "diff") tokens = tokenizeDiff(head);
  else if (family === "xml") tokens = tokenizeXml(head);
  else if (family === "yaml") tokens = tokenizeYaml(head);
  else if (family === "shell") tokens = tokenizeShell(head);
  else tokens = tokenizeGenericCode(head, family);

  return (
    <>
      {tokens.map((tok, idx) =>
        tok.kind === "plain" ? tok.text : (
          <span key={idx} className={`si-tok-${tok.kind}`}>
            {tok.text}
          </span>
        ),
      )}
      {tail}
    </>
  );
}
