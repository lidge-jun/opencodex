// Use the router's *kind* to qualify a reply. Its selected target is the initial
// choice and can be wrong after fallback. Never use it as the answer model.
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

// The model picker may prepend a provider or encode an inner slash as "-".
function alreadyNamed(input: string, model: string) {
  const slash = input.indexOf("/");
  const encoded = model.replaceAll("/", "-");
  return [input, ...(slash > 0 ? [input.slice(slash + 1)] : [])].some(
    (value) => value === model || value === encoded,
  );
}

const direct = ["explicit-account", "explicit-provider", "default-provider", "native"];

// OCX can normalize a synthetic picker row before resolving a policy or
// direct route. Only use the normalized base when the row confirms it.
// A real combo with a "--fast" suffix retains its exact configured name.
function chosen(input: string, requestedModel?: string) {
  const base = input.replace(/--(?:fast|minimal|low|medium|high|xhigh|max|ultra)$/, "");
  return requestedModel === base ? base : input;
}

/**
 * Routing settled on the model that this selection already names, so no reply can earn a label.
 * Anything unresolved, delegated, aliased or rewritten returns false and is judged at the end.
 */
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
    // An alias with the same spelling on a non-JEV strategy is still an
    // ordinary combo. No user-defined combo name is echoed into a transcript.
    return isJevAuto(choice) && d.selected?.tieBreak === "jev" ? "JEV Auto" : "combo";
  }
  if (d.routeKind === "policy") {
    // OCX uses policy/<id> in the trace even for a public profile alias.
    if (!same && !(selector(d.profile?.id) && d.requestedModel === "policy/" + d.profile.id)) return;
    return "route";
  }
  if (!direct.includes(d.routeKind)) return;
  if (r.provider === "combo" || alreadyNamed(choice, actual)) return;
  // A redirect, model alias, or a rewritten model on the direct path. Require
  // independent route evidence, not merely a different model in a response.
  if (!same && !rewritten && !(r.wireModel === actual && alreadyNamed(d.requestedModel, actual))) return;
  if (
    r.model !== actual &&
    r.wireModel !== actual &&
    !(delegated(r.wireModel ?? r.model) && delegated(r.attempts?.at(-1)?.model) && r.servedModel === actual)
  )
    return;
  return "route";
}

// A provider may choose its own model behind an automatic selector. Never
// print the virtual target as a physical model, even with a successful send.
function delegated(model: unknown) {
  return selector(model) && /(?:^|\/)(?:auto|automatic|default|router|fallback|jev-auto)$/i.test(model);
}
const title = (s: string) => s[0]!.toUpperCase() + s.slice(1);

// Never copy a selector, provider or account name into the label. Arbitrary
// physical models use the final model id, with private namespaces removed.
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

// Never treat identifiers from private dimensions as model display text.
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
  // A response can echo the synthetic combo selector as the
  // served and resolved model. Only discard a proven selector echo when
  // the response header independently confirms the final physical attempt.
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
  // Treat a contradictory header as a veto, even if OCX filtered the body
  // model out of the ledger. Never infer the winner from the header alone.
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
    // Require confirmation of the translated wire target. In particular an
    // earlier failed choice cannot substitute for the final successful send.
    if (
      served !== wire ||
      r.resolvedModel !== wire ||
      r.attempts?.slice(0, -1).some(a => a?.model === wire)
    )
      return;
  }
  return wire;
}


// The final log entry is captured in the same request closure, before
// publication. No disk scan, latest-row query, or correlation by timestamp.
export function finalReplyLabel(
  r: RequestLogEntry, requestId: string, headers: Headers, selector: string,
  servedHeader: string | null, locale: ReplyLabelLocale,
): string | undefined {
  if (r.requestId !== requestId || r.inboundProtocol !== "responses" || r.status !== 200
    // A forked thread is logged under the session it inherited.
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
