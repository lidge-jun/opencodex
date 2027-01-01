/** Hash URL helpers that distinguish deliberate navigation from passive normalization. */

/** Strip a leading `#` / `#/` so callers can pass either form. */
export function normalizeHashPath(hash: string): string {
  return hash.replace(/^#\/?/, "");
}

export function splitHashQuery(raw: string): { path: string; query: string } {
  const index = raw.indexOf("?");
  return index < 0 ? { path: raw, query: "" } : { path: raw.slice(0, index), query: raw.slice(index + 1) };
}

export function replaceHash(hash: string, win: Window = window): void {
  const raw = normalizeHashPath(hash);
  const current = normalizeHashPath(win.location.hash);
  if (current === raw) return;
  const nextUrl = `${win.location.pathname}${win.location.search}#${raw}`;
  win.history.replaceState(win.history.state, "", nextUrl);
}

/** Add a history entry without a "hashchange", for a page that already shows what the hash names. */
export function pushHash(hash: string, win: Window = window): void {
  const raw = normalizeHashPath(hash);
  if (normalizeHashPath(win.location.hash) === raw) return;
  win.history.pushState(null, "", win.location.pathname + win.location.search + "#" + raw);
}

export function navigateHash(hash: string, win: Window = window): void {
  const raw = normalizeHashPath(hash);
  const current = normalizeHashPath(win.location.hash);
  if (current === raw) return;
  win.location.hash = raw;
}
