import { homedir } from "node:os";

const SHOWN_SEGMENTS = new Set([
  "~", ".claude", ".codex", ".opencodex", ".config", "opencodex",
  "settings.json", "config.toml", "opencodex.config.toml", "opencodex-journal.json", "service-state.json",
  "Library", "Application Support", "Claude", "Claude-3p", "configLibrary", "AppData", "Roaming", "Local",
]);

export function displayPath(path: string, home: string = process.env.HOME?.trim() || homedir()): string {
  let shown = path;
  const trimmedHome = home.replace(/[\\/]+$/, "");
  if (trimmedHome && (path === trimmedHome || path.startsWith(`${trimmedHome}/`) || path.startsWith(`${trimmedHome}\\`))) {
    shown = `~${path.slice(trimmedHome.length)}`;
  }
  const parts = shown.split(/([\\/])/);
  const out: string[] = [];
  for (const part of parts) {
    if (part === "/" || part === "\\" || part === "") { out.push(part); continue; }
    const kept = SHOWN_SEGMENTS.has(part) || /^[A-Za-z]:$/.test(part);
    if (kept) { out.push(part); continue; }
    // Collapse "…/…" runs: the separator before this segment follows a previous mask.
    if (out.length >= 2 && out[out.length - 2] === "…" && (out[out.length - 1] === "/" || out[out.length - 1] === "\\")) {
      out.pop();
      continue;
    }
    out.push("…");
  }
  return out.join("");
}
