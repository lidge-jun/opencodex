/**
 * Static route scanner for the management surface.
 *
 * This exists because a route count is only useful if it is reproducible. The wp3 plan
 * originally reconciled `rg` line hits against a registry, and that identity cannot
 * balance: one guard line can register two routes (`PUT || PATCH`), a preceding sibling
 * guard can fix the method for every route after it, and two live routes are written as
 * `pathname !== "…"` so a `===` scan never sees them at all. One module
 * (`routing-analytics-routes.ts`) has one route and zero `===` literals, so a
 * literal-keyed check omits the module entirely. Worse, for `GET /api/storage` a `===`
 * scan finds only the dead shadowed copy in `logs-usage-routes.ts` and never the live
 * negated-guard one, so it would have mistaken the corpse for the patient.
 *
 * So this resolves `(method, path)` pairs instead of counting lines, and it maintains a
 * method NARROWING CONTEXT while walking statements in order:
 *
 * - `if (req.method !== "GET") return null;` at some brace depth narrows every later
 *   statement at that depth or deeper to GET, until the depth closes.
 * - `if (req.method === "POST") {` narrows only its own block.
 * - A same-line conjunction (`pathname === "/x" && req.method === "POST"`) binds only
 *   that route.
 *
 * Both nesting orders occur in real code and neither is inferable from the other:
 * `lab-routes.ts:196` narrows method BEFORE eight path literals, while
 * `storage-log-guard-routes.ts:112` opens with the path and puts the method guard INSIDE
 * at :113. A scanner that only looked forward and outward resolved none of the lab reads.
 *
 * FAIL LOUD, never guess. When a path guard is found with no resolvable method, the
 * route is returned with `method: null` and the caller is expected to fail. Defaulting
 * to GET is how a scanner produces a number nobody can trust.
 *
 * Out of scope by construction (declared in the registry's allowlist instead): regex
 * matching, `endsWith`, `pathname.slice`, and path constants. A static text walker
 * cannot resolve those, and pretending otherwise is what made the original figures
 * unreproducible.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface ScannedRoute {
  readonly path: string;
  /** null means the scanner could not resolve a method; callers must fail, not guess. */
  readonly method: HttpMethod | null;
  readonly line: number;
  /** `equality` for `pathname === "…"`, `negated` for `pathname !== "…"`. */
  readonly form: "equality" | "negated";
}

const METHODS: readonly HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

/** A `req.method !== "X"` early return in force from `depth` downward. */
interface Narrowing {
  readonly depth: number;
  readonly method: HttpMethod;
}

function stripCommentsAndStrings(line: string): string {
  // Only line comments matter here: the guards this scanner reads are single-line, and
  // a block comment mentioning `pathname === "/api/x"` inside a doc comment would
  // otherwise register as a route. Keeps string bodies, because the paths live in them.
  const idx = line.indexOf("//");
  if (idx === -1) return line;
  // Do not cut inside a string literal (`"http://…"`).
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}

function methodsOnLine(line: string): HttpMethod[] {
  const found: HttpMethod[] = [];
  for (const m of METHODS) {
    if (new RegExp(`method\\s*===\\s*"${m}"`).test(line)) found.push(m);
  }
  return found;
}

function depthDelta(line: string): number {
  let delta = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
    if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  return delta;
}

/**
 * Does this guard do nothing but hand the request to a handle function?
 *
 * A dispatcher keeps the path literal so the request never enters the child by accident,
 * then returns that child's handler. The child owns the route. Counting both files
 * reports the same route twice, and leaving the dispatcher unresolved reports a method
 * the dispatcher deliberately does not decide.
 *
 * A dynamic import followed by the return is the same shape. Any other statement,
 * including a return that is not a handle call, stays visible. A guard the scanner
 * cannot read must still fail loudly.
 */
function importedHandlerFiles(src: string, file: string): Map<string, string> {
  const found = new Map<string, string>();
  const pattern = /import\s+\{([^}]*)\}\s+from\s+"([^"]+)"/g;
  for (const match of src.matchAll(pattern)) {
    const specifier = match[2]!;
    if (!specifier.startsWith(".")) continue;
    const base = resolve(dirname(file), specifier);
    const resolved = [`${base}.ts`, `${base}/index.ts`].find(existsSync);
    if (!resolved) continue;
    const target = readFileSync(resolved, "utf8");
    for (const raw of match[1]!.split(",")) {
      const piece = raw.trim();
      if (!piece || piece.startsWith("type ")) continue;
      const name = piece.split(/\s+as\s+/).pop()!.trim();
      if (name) found.set(name, target);
    }
  }
  return found;
}

function isDelegationBlock(
  lines: readonly string[],
  start: number,
  path: string,
  imported: ReadonlyMap<string, string>,
): boolean {
  const sameLineHandle = /return\s+(?:await\s+)?(handle[A-Za-z0-9_]*)\s*\(/;
  const returnedHandle = /^return\s+(?:await\s+)?(handle[A-Za-z0-9_]*)\s*\(/;
  const importCall = /await\s+import\(/;
  const closeParen = /^\)\s*\{?$/;
  let sawDynamicImport = false;
  const ownsPath = (name: string | undefined): boolean => {
    if (!name) return false;
    const target = imported.get(name);
    return target !== undefined && target.includes(String.fromCharCode(34) + path + String.fromCharCode(34));
  };
  for (let j = start; j <= Math.min(start + 8, lines.length - 1); j++) {
    const ahead = stripCommentsAndStrings(lines[j] ?? "");
    const trimmed = ahead.trim();
    if (trimmed === "") continue;
    if (j === start) {
      const marker = trimmed.indexOf("return");
      const returned = marker < 0 ? "" : trimmed.slice(marker);
      if (ownsPath(sameLineHandle.exec(returned)?.[1])) return true;
      continue;
    }
    if (trimmed.startsWith("||") || trimmed.startsWith("&&") || trimmed === "{" || closeParen.test(trimmed)) continue;
    if (importCall.test(trimmed)) { sawDynamicImport = true; continue; }
    const name = returnedHandle.exec(trimmed)?.[1];
    if (name && (ownsPath(name) || sawDynamicImport)) return true;
    return false;
  }
  return false;
}

export function scanRoutes(file: string): ScannedRoute[] {
  const src = readFileSync(file, "utf8");
  const lines = src.split("\n");
  const imported = importedHandlerFiles(src, file);
  const routes: ScannedRoute[] = [];
  const narrowings: Narrowing[] = [];
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const line = stripCommentsAndStrings(raw);

    // A narrowing only survives while its brace depth is still open.
    while (narrowings.length > 0 && depth < narrowings[narrowings.length - 1]!.depth) {
      narrowings.pop();
    }

      const pathMatch = /pathname\s*(===|!==)\s*"([^"]+)"/.exec(line);
    if (pathMatch) {
      const form = pathMatch[1] === "===" ? "equality" as const : "negated" as const;
      const path = pathMatch[2]!;
      // A pure hand-off names the path so the wrong request never reaches the child,
      // and the child repeats the path where the work is. The registry row belongs to
      // the child. Skipping the hand-off here is what keeps that count at one.
      if (form === "equality" && isDelegationBlock(lines, i, path, imported)) {
        depth += depthDelta(line);
        continue;
      }
      // A guard can wrap across lines:
      //   if (\n  url.pathname === "/x"\n  && (req.method === "PUT" || req.method === "PATCH")\n) {
      // so the method clause is neither on the path line nor inside the opened block.
      // Read forward to the `)` that closes the condition and treat that whole span as
      // "the same line". Without this, `/api/codex-auth/pool-strategy` came back
      // unresolved -- which is the scanner behaving correctly, and is how this case was
      // found rather than assumed.
      let conditionSpan = line;
      if (!/\)\s*\{?\s*$/.test(line.trim()) || line.trim().startsWith("url.pathname")) {
        for (let j = i + 1; j <= Math.min(i + 4, lines.length - 1); j++) {
          const ahead = stripCommentsAndStrings(lines[j] ?? "");
          conditionSpan += " " + ahead;
          if (/^\s*\)\s*\{/.test(ahead) || /\)\s*\{\s*$/.test(ahead)) break;
          if (/pathname\s*(===|!==)\s*"/.test(ahead)) break;
        }
      }
      const sameLine = methodsOnLine(conditionSpan);
      // A negated path guard pairs with a negated method guard on the same line:
      // `if (pathname !== "/api/storage" || method !== "GET") return null` means the
      // route IS GET /api/storage. Read the negated form directly.
      const negatedSameLine: HttpMethod[] = [];
      for (const m of METHODS) {
        if (new RegExp(`method\\s*!==\\s*"${m}"`).test(conditionSpan)) negatedSameLine.push(m);
      }
      let method: HttpMethod | null = null;
      if (sameLine.length > 0) {
        // `PUT || PATCH` on one guard is TWO routes, not one. Emit every method in the
        // disjunction; a plan that counted this line once undercounted the surface.
        for (const m of sameLine) {
          routes.push({ path, method: m, line: i + 1, form });
        }
        depth += depthDelta(line);
        continue;
      }
      else if (negatedSameLine.length === 1) method = negatedSameLine[0]!;
      else {
        // Then the block this path guard opens (`{ if (method !== "GET") return null;`).
        for (let j = i + 1; j <= Math.min(i + 3, lines.length - 1); j++) {
          const ahead = stripCommentsAndStrings(lines[j] ?? "");
          if (/pathname\s*(===|!==)\s*"/.test(ahead)) break;
          const inner: HttpMethod[] = [];
          for (const m of METHODS) {
            if (new RegExp(`method\\s*!==\\s*"${m}"`).test(ahead)) inner.push(m);
          }
          if (inner.length === 1) { method = inner[0]!; break; }
          const eq = methodsOnLine(ahead);
          if (eq.length === 1) { method = eq[0]!; break; }
        }
        // Finally the narrowing context established by a preceding sibling guard.
        if (method === null && narrowings.length > 0) {
          method = narrowings[narrowings.length - 1]!.method;
        }
      }
      // A guard that only hands the path to another module defines no method here: the
      // verbs live in the handler it imports, and the registry declares them against
      // THAT module. Emitting an unresolved route for the dispatch site would report a
      // scanner gap that does not exist, and resolving it by adding a method list to the
      // guard would change behavior — the handler answers 405 for an unsupported verb,
      // while a narrowed guard would fall through to the generic dispatch and 404.
      // Prefix delegations (`pathname.startsWith(...)`) are already invisible for the
      // same reason; this is the equality-guard form of it.
      if (method === null && form === "equality" && isDelegationBlock(lines, i, path, imported)) {
        depth += depthDelta(line);
        continue;
      }
      routes.push({ path, method, line: i + 1, form });
    } else {
      // `if (req.method !== "GET") return null;` narrows everything after it.
      const negated = /method\s*!==\s*"([A-Z]+)"/.exec(line);
      if (negated && /return\s+null/.test(line)) {
        const m = negated[1] as HttpMethod;
        if (METHODS.includes(m)) narrowings.push({ depth, method: m });
      } else {
        // `if (req.method === "POST") {` narrows its own block.
        const eq = methodsOnLine(line);
        if (eq.length === 1 && line.includes("{") && !line.includes("pathname")) {
          narrowings.push({ depth: depth + 1, method: eq[0]! });
        }
      }
    }

    depth += depthDelta(line);
  }

  return routes;
}

/** Distinct `(method, path)` pairs, with unresolved-method routes surfaced separately. */
export function distinctRoutes(scanned: readonly ScannedRoute[]): {
  pairs: string[];
  unresolved: ScannedRoute[];
} {
  const pairs = new Set<string>();
  const unresolved: ScannedRoute[] = [];
  for (const r of scanned) {
    if (r.method === null) { unresolved.push(r); continue; }
    pairs.add(`${r.method} ${r.path}`);
  }
  return { pairs: [...pairs].sort(), unresolved };
}
