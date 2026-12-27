/**
 * String literals of a TypeScript or JavaScript source, without a parser dependency.
 *
 * Comments and regular expressions are skipped. A template literal is returned as one text in which
 * every interpolation is `*`; literals inside an interpolation are returned on their own.
 */
export interface StringLiteral { text: string; line: number }

/** A slash after one of these starts a regular expression although the previous token is a word. */
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "await", "yield", "instanceof",
]);
/** A slash after the closing parenthesis of one of these starts a regular expression, too. */
const CONDITION_WORD = new Set(["if", "while", "for", "with"]);
const ESCAPED_WHITESPACE = new Set(["n", "r", "t", "b", "f", "v", "0", "u", "x"]);

export function stringLiterals(source: string): StringLiteral[] {
  const found: StringLiteral[] = [];
  let at = 0;
  let line = 1;

  const advance = (): string => {
    const char = source[at++] ?? "";
    if (char === "\n") line += 1;
    return char;
  };

  const escaped = (): string => {
    const char = advance();
    if (char === "\\") return "/"; // a separator in a Windows path
    if (char === "\n") return "";
    return ESCAPED_WHITESPACE.has(char) ? " " : char;
  };

  const quoted = (quote: string): void => {
    const start = line;
    let text = "";
    while (at < source.length) {
      const char = advance();
      if (char === quote || char === "\n") break;
      text += char === "\\" ? escaped() : char;
    }
    found.push({ text, line: start });
  };

  /** `raw` is a String.raw template, where a backslash stands for itself. */
  const template = (raw: boolean): void => {
    const start = line;
    let text = "";
    while (at < source.length) {
      const char = advance();
      if (char === "`") break;
      if (char === "\\") text += raw && source[at] !== "`" ? "/" : escaped();
      else if (char === "$" && source[at] === "{") {
        at += 1;
        text += "*";
        code(true);
      } else text += char;
    }
    found.push({ text, line: start });
  };

  /** Length of the regular expression at `at` (just past its slash), or 0 for a division. */
  const regexLength = (): number => {
    let inClass = false;
    for (let index = at; index < source.length && source[index] !== "\n"; index += 1) {
      const char = source[index];
      if (char === "\\") index += 1;
      else if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) return index + 1 - at;
    }
    return 0;
  };

  function code(insideTemplate: boolean): void {
    let depth = 0;
    let afterValue = false;
    let word = "";
    let previousWord = "";
    let afterDot = false;
    let property = false;
    const conditions: boolean[] = [];
    while (at < source.length) {
      const char = advance();
      if (/\s/.test(char)) continue;
      if (char === "/" && source[at] === "/") {
        while (at < source.length && source[at] !== "\n") at += 1;
      } else if (char === "/" && source[at] === "*") {
        advance();
        while (at < source.length && !(source[at] === "*" && source[at + 1] === "/")) advance();
        at += 2;
      } else if (char === "/" && !afterValue && regexLength() > 0) {
        at += regexLength();
        afterValue = true;
      } else if (char === '"' || char === "'") {
        quoted(char);
        afterValue = true;
      } else if (char === "`") {
        template(word === "raw");
        afterValue = true;
      } else if (/[\w$]/.test(char)) {
        previousWord = word;
        word = char;
        while (/[\w$]/.test(source[at] ?? "")) word += source[at++];
        // A property may be named like a keyword: xs.with(0, 1) is a call, and x.in is a value.
        property = afterDot;
        afterDot = false;
        afterValue = property || !REGEX_AFTER_WORD.has(word);
        if (word === "await" && previousWord === "for") word = "for";
      } else {
        if (char === "{") depth += 1;
        if (char === "}") {
          if (insideTemplate && depth === 0) return;
          depth -= 1;
        }
        if (char === "(") conditions.push(!property && CONDITION_WORD.has(word));
        afterValue = char === "]" || (char === ")" && !conditions.pop());
        word = "";
        afterDot = char === "." && source[at - 2] !== "."; // the last dot of a spread is no property access
      }
    }
  }

  code(false);
  return found;
}
