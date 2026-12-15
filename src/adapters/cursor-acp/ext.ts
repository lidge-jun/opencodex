/**
 * Cursor ACP extension requests and notifications (`cursor/update_todos`, `cursor/ask_question`,
 * `cursor/create_plan`, and fallback `cursor/*`). Mirrors GOAT2 `goat2-engine-cursor/src/ext.rs`.
 *
 * In headless OpenCodex proxy turns there is no interactive user attached to the child process, so
 * extension requests are parsed cleanly and answered immediately without hanging the JSON-RPC loop:
 * - `cursor/update_todos` merges per-session todos and answers `{}`.
 * - `cursor/ask_question` parses questions and answers `{ outcome: { outcome: "cancelled" } }` (and
 *   exposes `buildCursorAskQuestionAnswer` for structured answering parity).
 * - `cursor/create_plan` extracts plan markdown and answers `{ outcome: { outcome: "cancelled" } }`
 *   (and exposes `buildCursorCreatePlanAnswer` for accept/reject parity).
 * - Any other `cursor/*` extension request (e.g. `cursor/task`) answers `{}`.
 */

const MAX_TODOS = 200;
const MAX_TODO_SESSIONS = 64;
const MAX_TOOL_SESSIONS = 1024;

export interface CursorTodoEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority: "low" | "medium" | "high";
}

export interface CursorQuestionOption {
  id: string;
  label: string;
  description: string;
}

export interface CursorQuestion {
  id: string;
  prompt: string;
  options: CursorQuestionOption[];
  allowMultiple: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * Parse one Cursor todo item into a normalized plan entry.
 * Returns `"cancel"` for cancelled todos (removes existing entry), `undefined` for malformed items.
 */
function parseTodoEntry(raw: unknown): CursorTodoEntry | "cancel" | undefined {
  const content = typeof raw === "string"
    ? raw
    : isPlainObject(raw) ? firstText(raw, ["content", "text", "title"]) : undefined;
  if (!content || !content.trim()) return undefined;
  const rawStatus = isPlainObject(raw) ? firstText(raw, ["status"]) ?? "pending" : "pending";
  if (rawStatus === "cancelled" || rawStatus === "canceled") return "cancel";
  const status: CursorTodoEntry["status"] =
    rawStatus === "completed" || rawStatus === "done"
      ? "completed"
      : rawStatus === "in_progress" || rawStatus === "inProgress" || rawStatus === "running"
        ? "in_progress"
        : "pending";
  const rawPriority = isPlainObject(raw) ? firstText(raw, ["priority"]) ?? "medium" : "medium";
  const priority: CursorTodoEntry["priority"] =
    rawPriority === "high" ? "high" : rawPriority === "low" ? "low" : "medium";
  return { content, status, priority };
}

/** Per-process todo list tracker keyed by session (root or subagent). */
export class CursorTodoTracker {
  private readonly lists = new Map<string, Array<{ id?: string; entry: CursorTodoEntry }>>();
  private readonly toolSessions = new Map<string, string>();
  private readonly toolOrder: string[] = [];

  /** Observe `session/update` params to map `toolCallId -> sessionId`. */
  observeUpdate(params: unknown): void {
    if (!isPlainObject(params)) return;
    const update = params.update;
    if (!isPlainObject(update)) return;
    const kind = update.sessionUpdate;
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!sessionId || !toolCallId || this.toolSessions.has(toolCallId)) return;
    if (this.toolOrder.length >= MAX_TOOL_SESSIONS) {
      const oldest = this.toolOrder.shift();
      if (oldest !== undefined) this.toolSessions.delete(oldest);
    }
    this.toolSessions.set(toolCallId, sessionId);
    this.toolOrder.push(toolCallId);
  }

  /** Apply a `cursor/update_todos` request or notification and return the resulting session plan. */
  applyUpdate(params: unknown): { sessionId?: string; entries: CursorTodoEntry[] } | undefined {
    if (!isPlainObject(params)) return undefined;
    const rawList = Array.isArray(params.todos)
      ? params.todos
      : Array.isArray(params.entries) ? params.entries : undefined;
    if (!rawList) return undefined;
    const explicitSession = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const toolCallId = typeof params.toolCallId === "string" ? params.toolCallId : undefined;
    const resolvedSession = explicitSession ?? (toolCallId ? this.toolSessions.get(toolCallId) : undefined);
    const key = resolvedSession ?? "";
    let list = this.lists.get(key);
    if (!list) {
      if (this.lists.size >= MAX_TODO_SESSIONS) {
        const oldestKey = this.lists.keys().next().value;
        if (oldestKey !== undefined) this.lists.delete(oldestKey);
      }
      list = [];
      this.lists.set(key, list);
    }
    if (params.merge !== true) {
      list.length = 0;
    }
    for (const rawTodo of rawList) {
      const parsed = parseTodoEntry(rawTodo);
      if (parsed === undefined) continue;
      const id = isPlainObject(rawTodo) && typeof rawTodo.id === "string" ? rawTodo.id : undefined;
      const existingIdx = id !== undefined ? list.findIndex(item => item.id === id) : -1;
      if (parsed === "cancel") {
        if (existingIdx >= 0) list.splice(existingIdx, 1);
      } else if (existingIdx >= 0) {
        list[existingIdx]!.entry = parsed;
      } else if (list.length < MAX_TODOS) {
        list.push({ id, entry: parsed });
      }
    }
    return {
      ...(resolvedSession ? { sessionId: resolvedSession } : {}),
      entries: list.map(item => ({ ...item.entry })),
    };
  }

  getEntries(sessionId?: string): CursorTodoEntry[] {
    return (this.lists.get(sessionId ?? "") ?? []).map(item => ({ ...item.entry }));
  }
}

/** Parse `cursor/ask_question` params into normalized questions. */
export function parseCursorQuestions(params: unknown): CursorQuestion[] {
  const source = isPlainObject(params) && Array.isArray(params.questions)
    ? params.questions
    : isPlainObject(params) ? [params] : [];
  return source.map((raw, index) => {
    const q = isPlainObject(raw) ? raw : {};
    const id = firstText(q, ["id"]) ?? `question-${index}`;
    const prompt = firstText(q, ["prompt", "question", "text"]) ?? "Cursor has a question";
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options: CursorQuestionOption[] = [];
    for (const rawOpt of rawOptions) {
      if (typeof rawOpt === "string") {
        options.push({ id: rawOpt, label: rawOpt, description: "" });
        continue;
      }
      if (!isPlainObject(rawOpt)) continue;
      const label = firstText(rawOpt, ["label", "text", "id"]);
      if (!label) continue;
      options.push({
        id: firstText(rawOpt, ["id", "value"]) ?? label,
        label,
        description: firstText(rawOpt, ["description"]) ?? "",
      });
    }
    return {
      id,
      prompt,
      options,
      allowMultiple: q.allowMultiple === true,
    };
  });
}

/** Build Cursor's `AskQuestionResult` envelope (mirrors `goat2-engine-cursor/src/ext.rs`). */
export function buildCursorAskQuestionAnswer(
  questions: readonly CursorQuestion[],
  answers?: Record<string, string | readonly string[]>,
): Record<string, unknown> {
  if (!answers) return { outcome: { outcome: "cancelled" } };
  const result: Array<Record<string, unknown>> = [];
  for (const question of questions) {
    const raw = answers[question.id];
    if (raw === undefined) continue;
    const values = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string")
      : typeof raw === "string" ? [raw] : [];
    const selectedOptionIds: string[] = [];
    const freeform: string[] = [];
    for (const val of values) {
      const picked = question.options.find(opt => opt.id === val)
        ?? question.options.find(opt => opt.label === val);
      if (picked) {
        selectedOptionIds.push(picked.id);
      } else if (val.trim().length > 0) {
        freeform.push(val);
      }
    }
    const entry: Record<string, unknown> = {
      questionId: question.id,
      selectedOptionIds,
    };
    if (freeform.length > 0) entry.freeformText = freeform.join("\n");
    result.push(entry);
  }
  return { outcome: { outcome: "answered", answers: result } };
}

/** Build Cursor's `cursor/create_plan` outcome envelope. */
export function buildCursorCreatePlanAnswer(choice?: "accept" | "reject"): Record<string, unknown> {
  const outcome = choice === "accept" ? "accepted" : choice === "reject" ? "rejected" : "cancelled";
  return { outcome: { outcome } };
}

export type CursorExtRequestOutcome =
  | { handled: true; response: Record<string, unknown>; todos?: { sessionId?: string; entries: CursorTodoEntry[] } }
  | { handled: false };

/**
 * Handle an agent-to-client Cursor extension request (`cursor/*`).
 * Non-`cursor/*` methods return `{ handled: false }` so the caller answers `-32601 Method not found`.
 */
export function handleCursorExtRequest(
  method: string,
  params: unknown,
  todos: CursorTodoTracker,
): CursorExtRequestOutcome {
  if (method === "cursor/update_todos") {
    const updated = todos.applyUpdate(params);
    return { handled: true, response: {}, ...(updated ? { todos: updated } : {}) };
  }
  if (method === "cursor/ask_question") {
    parseCursorQuestions(params);
    return { handled: true, response: buildCursorAskQuestionAnswer([], undefined) };
  }
  if (method === "cursor/create_plan") {
    return { handled: true, response: buildCursorCreatePlanAnswer(undefined) };
  }
  if (method.startsWith("cursor/")) {
    return { handled: true, response: {} };
  }
  return { handled: false };
}

/** Handle an agent-to-client Cursor extension notification (`cursor/update_todos`). */
export function handleCursorExtNotification(
  method: string,
  params: unknown,
  todos: CursorTodoTracker,
): { sessionId?: string; entries: CursorTodoEntry[] } | undefined {
  if (method !== "cursor/update_todos") return undefined;
  return todos.applyUpdate(params);
}
