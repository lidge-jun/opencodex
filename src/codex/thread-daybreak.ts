import { lstatSync } from "node:fs";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { isConcreteCodexDaybreakModelId } from "../providers/model-discovery-limits";
import { openCodexStateForPreflight } from "./history-state-open";
import { resolveCodexStateDbPath } from "./paths";

const THREAD_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const THREAD_CHOICE = "SELECT 1 FROM threads WHERE id = ? AND archived = 0 AND daybreak_enabled = 1 AND model_provider = 'openai' AND model = ?";

/**
 * Read only a live thread's own choice. This answers what the client wants, never what a
 * credential may do. No cached positives: turning Blue off must affect the very next request.
 */
export function threadRequestsDaybreak(headers: Headers, model: string, selector: unknown = model): boolean {
  const id = headers.get("thread-id");
  if (!id || !THREAD_ID.test(id) || !isConcreteCodexDaybreakModelId(model)
    || (selector !== model && selector !== `${model}--fast`)
    || headers.get("x-codex-parent-thread-id") === id) return false;
  try {
    const path = resolveCodexStateDbPath({
      readConfig: file => readBoundedRegularFileSync(file, 1024 * 1024, { followFinalSymlink: true }).toString("utf8"),
    });
    if (!lstatSync(path).isFile()) return false;
    const db = openCodexStateForPreflight(path);
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN");
      if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='threads'").get()) return false;
      // No scans on the request path, including on an unknown or partially migrated schema.
      const plan = db.query<{ detail: string }, [string, string]>("EXPLAIN QUERY PLAN " + THREAD_CHOICE).all(id, selector);
      if (plan.length !== 1 || !/^SEARCH threads USING .*\(id=\?/.test(plan[0]!.detail)) return false;
      return db.query(THREAD_CHOICE).get(id, selector) != null;
    } finally {
      db.close();
    }
  } catch {
    // A missing column, busy database or unreadable profile is not affirmative consent.
    return false;
  }
}
