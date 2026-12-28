// Bind the closing frames of one Responses stream and recognize the control
// events that OCX or the backend may interleave with them.
type Row = Record<string, any>;

function only(value: unknown, ...fields: string[]): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => fields.includes(key));
}

/** A lane counts only if both endpoints bind it and every occurrence agrees. */
export class StreamIdentity {
  id?: string;
  private lane?: string;
  private laneConfirmed = false;
  private conflict = false;
  private created = false;
  private completed = false;
  private initialModel?: unknown;
  /** `echoes` are names OCX itself writes as `response.model`. They say nothing about the answer. */
  constructor(readonly served: string | null, private readonly echoes: readonly string[] = []) {}
  track(event: Row) {
    const lane = event.stream_id;
    if (event.type === "response.created") {
      if (this.created) this.conflict = true;
      this.created = true;
      this.id = event.response?.id;
      this.initialModel = event.response?.model;
      if (typeof lane === "string" && lane.length > 0 && Buffer.byteLength(lane) <= 512
        && !/[\u0000-\u0020\u007f]/.test(lane)) this.lane = lane;
    }
    if ((lane !== undefined && lane !== this.lane)
      || (event.response?.stream_id !== undefined && event.response.stream_id !== lane)) this.conflict = true;
    if (event.type === "response.completed") {
      this.completed = typeof this.id === "string" && this.id.length > 0 && event.response?.id === this.id;
      this.laneConfirmed = !!this.lane && lane === this.lane && this.completed;
    }
  }
  bound() {
    return !this.conflict && this.completed && (!this.lane || this.laneConfirmed);
  }
  echo(model: unknown) {
    return typeof model === "string" && this.echoes.includes(model);
  }
  modelsAgree(model: unknown) {
    const named = [this.initialModel, model, this.served ?? undefined].filter(v => v !== undefined && !this.echo(v));
    return named.every(v => typeof v === "string" && !!v && v === named[0]);
  }
  matches(event: Row) {
    return event.stream_id === undefined || (this.laneConfirmed && !this.conflict && event.stream_id === this.lane);
  }
}

function decimal(value: string, max: number) {
  return /^(?:0|[1-9][0-9]{0,12})(?:\.[0-9]{1,6})?$/.test(value) && Number(value) <= max;
}
const flagHeaders = ["x-reasoning-included", "x-codex-credits-has-credits", "x-codex-credits-unlimited",
  "x-codex-safety-buffering-enabled"];
// Only quota windows and a repeat of the HTTP model header are output-free.
function projectedHeaders(headers: unknown, served: string | null) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false;
  return Object.entries(headers).every(([name, value]) => {
    if (typeof value !== "string") return false;
    if (flagHeaders.includes(name)) return value === "true" || value === "false";
    switch (name) {
      case "openai-model": return !!served && value === served;
      case "x-codex-active-limit": return value === "codex" || value === "codex_bengalfox";
      case "x-codex-credits-balance": return decimal(value, 1e12);
    }
    const field = /^x-codex-(?:bengalfox-)?(?:primary|secondary|tertiary)-(used-percent|window-minutes|reset-at)$/.exec(name)?.[1];
    if (field === "used-percent") return decimal(value, 100);
    return !!field && /^(?:0|[1-9][0-9]{0,11})$/.test(value)
      && Number(value) <= (field === "window-minutes" ? 1e7 : 1e11);
  });
}
function quotaWindow(v: unknown) {
  return v === undefined || (only(v, "used_percent", "window_minutes", "reset_at")
    && Number.isFinite(v.used_percent) && v.used_percent >= 0 && v.used_percent <= 100
    && [v.window_minutes, v.reset_at].every(x => x === undefined || (Number.isSafeInteger(x) && x >= 0)));
}

/** Known events without output. A changed model identity or an extra field is not one of them. */
export function outputFree(e: Row, identity: StreamIdentity) {
  switch (e.type) {
    case "keepalive":
      return only(e, "type");
    case "response.heartbeat":
      return only(e, "type", "sequence_number", "replayUnsafe", "stream_id") && identity.matches(e)
        && (e.replayUnsafe === undefined || e.replayUnsafe === false);
    case "response.metadata":
      // A bare notice. Anything with content is reviewed separately.
      return only(e, "type", "sequence_number", "response_id", "metadata", "replayUnsafe", "stream_id") && identity.matches(e)
        && (e.replayUnsafe === undefined || e.replayUnsafe === false)
        && (e.response_id === undefined || (!!identity.id && e.response_id === identity.id))
        && only(e.metadata, "type") && (e.metadata.type === undefined || e.metadata.type === "safety_buffering");
    case "codex.response.metadata":
      return only(e, "type", "sequence_number", "headers") && projectedHeaders(e.headers, identity.served);
    case "codex.rate_limits": {
      const { rate_limits: limits, credits } = e;
      return only(e, "type", "sequence_number", "rate_limits", "credits", "plan_type", "limit_name", "metered_limit_name")
        && [e.plan_type, e.limit_name, e.metered_limit_name].every(v =>
          v === undefined || (typeof v === "string" && /^[a-z0-9_-]{1,64}$/.test(v)))
        && (limits === undefined || (only(limits, "allowed", "limit_reached", "primary", "secondary")
          && quotaWindow(limits.primary) && quotaWindow(limits.secondary)
          && [limits.allowed, limits.limit_reached].every(v => v === undefined || typeof v === "boolean")))
        && (credits === undefined || (only(credits, "has_credits", "unlimited")
          && Object.values(credits).every(v => typeof v === "boolean")));
    }
    default:
      return false;
  }
}

/** Lane-bound events and projected quota or model headers need a fully bound response. */
export function needsBinding(e: Row) {
  return e.stream_id !== undefined
    || (e.type === "codex.response.metadata" && Object.keys(e.headers).some(name => !flagHeaders.includes(name)));
}

/** Codex can ask OCX to omit these fields. The final copies always carry them. */
export function excludedFields(header: string | null): Set<string> {
  if (!header || header.length > 128) return new Set();
  const fields = header.split(",").map(s => s.trim());
  return fields.length === new Set(fields).size
    && fields.every(s => s === "reasoning.added.encrypted_content" || s === "delta.sequence_number")
    ? new Set(fields) : new Set();
}

function hiddenItem(item: unknown, allowMissing = false): item is Row {
  return only(item, "type", "id", "summary", "encrypted_content") && item.type === "reasoning"
    && typeof item.id === "string" && !!item.id.trim() && Array.isArray(item.summary) && !item.summary.length
    && ((allowMissing && !Object.hasOwn(item, "encrypted_content"))
      || (typeof item.encrypted_content === "string" && !!item.encrypted_content.trim()));
}
export function sameHidden(item: unknown, expected: Row) {
  return hiddenItem(item) && item.id === expected.id
    && (!Object.hasOwn(expected, "encrypted_content") || item.encrypted_content === expected.encrypted_content);
}

/** Signed reasoning may follow the reply as complete added/done pairs at the next indexes. */
export class HiddenTail {
  readonly items: Row[] = [];
  private pending?: Row;
  constructor(private readonly omit: Set<string>) {}
  accept(e: Row, closedIndex: unknown) {
    if (!only(e, "type", "sequence_number", "output_index", "item") || !Number.isSafeInteger(closedIndex)
      || Number(closedIndex) < 0 || e.output_index !== Number(closedIndex) + this.items.length + 1) return false;
    if (e.type === "response.output_item.added") {
      if (this.pending || !hiddenItem(e.item, this.omit.has("reasoning.added.encrypted_content"))) return false;
      this.pending = e.item;
      return true;
    }
    if (!this.pending || !sameHidden(e.item, this.pending)) return false;
    this.items.push(e.item);
    this.pending = undefined;
    return true;
  }
  settled() {
    return !this.pending;
  }
  /** The terminal copy must list the reply and exactly these items after it. */
  matches(output: Row[], index: number, copy: Row) {
    return output[index] === copy && output.length === index + 1 + this.items.length
      && this.items.every((entry, j) => sameHidden(output[index + 1 + j], entry)
        && output.findIndex(v => v.id === entry.id) === index + 1 + j);
  }
}
