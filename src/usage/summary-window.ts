/**
 * Usage summary windows: range names, local-day bounds, and the day grid.
 *
 * The accumulator re-exports the public parsers and imports the grid helpers.
 */
import { UsageTimeWindow } from "./time-range";
import { MAX_USAGE_DAY_BUCKETS, type UsageRange, type UsageSurface } from "./summary";

const DAY_MS = 86_400_000;
export function parseRange(input: string | null | undefined): UsageRange {
  // `1d` normalises here rather than becoming a second union member: a second
  // member would need its own cache slot, its own grid arm and its own test
  // matrix for no user-visible gain.
  if (input === "today" || input === "1d") return "today";
  if (input === "7d" || input === "30d" || input === "all") return input;
  return "30d";
}

export function parseUsageSurface(input: string | null | undefined): UsageSurface {
  if (input === "codex" || input === "claude" || input === "grok") return input;
  return "all";
}

export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function rangeWindow(range: UsageRange, now: number): { since: number | null; days: number } {
  // Handled before the others because the fallthrough below is the `all`
  // window: a range that reaches it is silently reported as all-time history,
  // which for a cost surface is a plausible-looking wrong answer rather than a
  // visible failure.
  if (range === "today") return { since: startOfLocalDay(now), days: 1 };
  if (range === "7d") {
    const start = new Date(startOfLocalDay(now));
    start.setDate(start.getDate() - 6);
    return { since: start.getTime(), days: 7 };
  }
  if (range === "30d") {
    const start = new Date(startOfLocalDay(now));
    start.setDate(start.getDate() - 29);
    return { since: start.getTime(), days: 30 };
  }
  return { since: null, days: 0 };
}

export function localDateKey(ts: number): string {
  const d = new Date(ts);
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function dayCountForAllRange(oldest: number | null, now: number): number {
  if (oldest === null) return 1;
  const days = Math.ceil((now - oldest) / DAY_MS) + 1;
  return Math.min(MAX_USAGE_DAY_BUCKETS, Math.max(1, days));
}

export function customWindowDates(window: UsageTimeWindow): string[] {
  const start = startOfLocalDay(window.since);
  const date = new Date(startOfLocalDay(window.until));
  const dates: string[] = [];
  while (date.getTime() >= start && dates.length < MAX_USAGE_DAY_BUCKETS) {
    dates.push(localDateKey(date.getTime()));
    const previous = date.getTime();
    date.setDate(date.getDate() - 1);
    date.setHours(0, 0, 0, 0);
    // A skipped civil day can normalize back to this same midnight (Apia, 2011).
    // Move through the preceding instant to find the prior existing local day.
    if (date.getTime() >= previous) {
      date.setTime(previous - 1);
      date.setHours(0, 0, 0, 0);
    }
  }
  return dates.reverse();
}

