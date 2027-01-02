import { replyLabel, type ReplyLabelLocale, type ReplyLabelSource as Source } from "../../combos/reply-label";
import { outboundCredentials } from "../../lib/outbound-credential-registry";
import type { PersistedUsageAttempt } from "../../usage/log-normalize";
import type { RequestLogContext, RequestLogEntry } from "../request-log";
import { nativeLogConversationIdFromHeaders } from "../request-log-conversation";

const isJevAuto = (v: unknown) => v === "jev-auto" || v === "combo/jev-auto";
export function selector(v: unknown): v is string {
  return (
    typeof v === "string" && v.length > 0 && v.length <= 256 && v.trim() === v && !/[\x00-\x1f\x7f]/.test(v)
  );
}

function alreadyNamed(input: string, model: string) {
  const slash = input.indexOf("/");
  const encoded = model.replaceAll("/", "-");
  return [input, ...(slash > 0 ? [input.slice(slash + 1)] : [])].some(
    (value) => value === model || value === encoded,
  );
}

const direct = ["explicit-account", "explicit-provider", "default-provider", "native"];

function chosen(input: string, requestedModel?: string) {
  const base = input.replace(/--(?:fast|minimal|low|medium|high|xhigh|max|ultra)$/, "");
  return requestedModel === base ? base : input;
}

export function fixedSelection(r: RequestLogContext, input: string): boolean {
  const d = r.routeDecision, wire = r.wireModel ?? r.activeAttempt?.model;
  return d?.version === 1 && direct.includes(d.routeKind) && r.provider !== "combo"
    && selector(wire) && !delegated(wire) && alreadyNamed(chosen(input, r.requestedModel), wire);
}

function sourceFor(r: RequestLogEntry, input: string, actual: string): Source | undefined {
  const d = r.routeDecision;
  if (!selector(input) || d?.version !== 1 || !selector(d.requestedModel)) return;
  const choice = chosen(input, r.requestedModel);
  const rewritten = r.shadowCallRewrittenFrom === choice;
  if (r.requestedModel !== choice && !rewritten) return;
  const same = d.requestedModel === choice;
  if (d.routeKind === "combo") {
    if (
      r.provider !== "combo" ||
      r.model !== r.requestedModel ||
      (!same && !(rewritten && d.requestedModel === r.requestedModel))
    )
      return;
    return isJevAuto(choice) && d.selected?.tieBreak === "jev" ? "JEV Auto" : "combo";
  }
  if (d.routeKind === "policy") {
    if (!same && !(selector(d.profile?.id) && d.requestedModel === "policy/" + d.profile.id)) return;
    return "route";
  }
  if (!direct.includes(d.routeKind)) return;
  if (r.provider === "combo" || alreadyNamed(choice, actual)) return;
  if (!same && !rewritten && !(r.wireModel === actual && alreadyNamed(d.requestedModel, actual))) return;
  if (
    r.model !== actual &&
    r.wireModel !== actual &&
    !(delegated(r.wireModel ?? r.model) && delegated(r.attempts?.at(-1)?.model) && r.servedModel === actual)
  )
    return;
  return "route";
}

function delegated(model: unknown) {
  return selector(model) && /(?:^|\/)(?:auto|automatic|default|router|fallback|jev-auto)$/i.test(model);
}
const title = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export function publicId(id: unknown): string | undefined {
  if (
    typeof id !== "string" ||
    id.length > 128 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*){0,3}$/.test(id) ||
    /^(?:policy|combo)\//i.test(id)
  )
    return;
  const tail = id.slice(id.lastIndexOf("/") + 1);
  if (
    tail.length > 96 ||
    delegated(tail) ||
    /^(?:unknown|undefined|null|redacted|combo|policy)$/i.test(tail) ||
    /(?:^|[-_.:])(?:api[-_]?key|secret|private|dummy|password|account|token|bearer|authorization|sk|ghp|github_pat|key|session|user)(?:$|[-_.:])/i.test(
      tail,
    ) ||
    /(?:[a-f\d]{24,}|[a-zA-Z0-9]{36,}|\d{12,})/i.test(tail) ||
    !/[a-z]/i.test(tail)
  )
    return;
  return tail;
}

function display(id: unknown): string | undefined {
  const model = publicId(id);
  if (!model) return;
  const gpt = /^gpt-(\d{1,2}(?:\.\d{1,2})?)-(astra|sol|terra|luna)$/.exec(model);
  if (gpt) return "GPT-" + gpt[1] + " " + title(gpt[2]!);
  if (/^gemini-\d(?:\.\d)?-(flash|argon|pro)$/.test(model)) return model.split("-").map(title).join(" ");
  if (/^claude-(opus|fable|sonnet)-\d-\d$/.test(model))
    return model
      .replace(/-(\d)-(\d)$/, "-$1.$2")
      .split("-")
      .map(title)
      .join(" ");
  if (/^kimi-k\d\.\d-pro(-highspeed)?$/.test(model)) return model.split("-").map(title).join(" ");
  return model;
}

function distinctModel(r: RequestLogEntry, actual: string) {
  const id = publicId(actual);
  if (!id) return;
  for (const entry of [r, ...r.attempts ?? []]) {
    for (const value of [
      entry?.accountLogLabel,
      entry?.accountTag,
      r.apiKeyId,
      entry?.provider,
      r.conversationId,
      r.requestId,
    ]) {
      if (typeof value === "string" && (actual === value || id === value)) return;
    }
  }
  const credentials = outboundCredentials();
  if (!credentials.complete() || credentials.matches(actual)) return;
  return display(actual);
}

function successfulModel(r: RequestLogEntry, last: PersistedUsageAttempt, header?: string | null) {
  if (!selector(last.model)) return;
  const wire = r.wireModel ?? last.model,
    served = r.servedModel;
  if (!selector(wire)) return;
  if (
    r.provider === "combo" &&
    r.routeDecision?.routeKind === "combo" &&
    served === r.requestedModel &&
    served === r.resolvedModel &&
    served === r.model &&
    served !== last.model &&
    wire === last.model &&
    header === last.model
  )
    return last.model;
  if (header != null && header !== (served ?? wire)) return;
  if (delegated(wire)) {
    if (
      !selector(served) ||
      header !== served ||
      r.resolvedModel !== served ||
      !delegated(last.model) ||
      delegated(served)
    )
      return;
    return served;
  }
  if (served != null && served !== wire) return;
  if (served == null && r.resolvedModel != null && r.resolvedModel !== wire) return;
  if (
    served == null &&
    wire === r.requestedModel &&
    (r.provider === "combo" || r.routeDecision?.routeKind === "policy")
  )
    return;
  if (wire !== last.model) {
    if (
      served !== wire ||
      r.resolvedModel !== wire ||
      r.attempts?.slice(0, -1).some(a => a?.model === wire)
    )
      return;
  }
  return wire;
}


export function finalReplyLabel(
  r: RequestLogEntry, requestId: string, headers: Headers, selector: string,
  servedHeader: string | null, locale: ReplyLabelLocale,
): string | undefined {
  if (r.requestId !== requestId || r.inboundProtocol !== "responses" || r.status !== 200
    || !r.conversationId || r.conversationId !== nativeLogConversationIdFromHeaders(headers)
    || r.surface || r.link || r.errorCode || r.localTerminalReason || r.failureStage || r.failureCause
    || r.terminalSource === "synthetic" || r.attemptNormalizationDropped
    || (r.terminalStatus && r.terminalStatus !== "completed")
    || (r.closeReason && r.closeReason !== "terminal" && r.closeReason !== "non_stream")) return;
  const attempts = r.attempts;
  const last = attempts?.at(-1);
  if (!attempts || !last || last.status !== 200 || last.locallyAnswered || last.errorCode || last.streamAborted
    || !Number.isSafeInteger(last.sendCount) || last.sendCount < 1) return;
  if (attempts.slice(0, -1).some(a => a.status === 200 && !a.errorCode && !a.streamAborted)) return;
  const actual = successfulModel(r, last, servedHeader);
  if (!actual) return;
  const source = sourceFor(r, selector, actual);
  if (!source) return;
  const name = distinctModel(r, actual);
  if (name) return replyLabel(locale, source, name, last);
}
