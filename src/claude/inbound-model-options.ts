import { markProxyError } from "../lib/client-error-body";
import type { OcxConfig, OcxClaudeCodeConfig, OcxRequestOptions } from "../types";
import { isAnthropicOutputSchema, satisfiesOpenAiStrictSchema } from "../adapters/anthropic-output-schema";
import { resolveAlias } from "./alias";
import { configuredClassifierRoute } from "./classifier-routing";
import { stripOneMillionMarker } from "./context-windows";
import { isKnownDesktop3pModelId, isUnresolvedDesktop3pAlias, resolveDesktop3pAlias } from "./desktop-3p";
import { desktopProfileRouteForAlias, validDateAlias } from "./desktop-profile";
import { AnthropicRequestError, DesktopModelMappingUnavailableError, isRec, type Rec } from "./inbound-records";

function isClaudeClassifierModel(model: string): boolean {
  const stripped = model.replace(/-\d{8}$/, "");
  return /^claude-opus-[45]/.test(stripped);
}

/** Alias first, then modelMap: exact id, then date-suffix-stripped (`-\d{8}$`), then classifier affinity/config, else passthrough. */
export function resolveInboundModel(model: string, cc?: OcxClaudeCodeConfig): string {
  // Defensive: Desktop/CLI strip the [1m] context-variant marker client-side, but a
  // leaking build must not break alias decode (devlog 138 — the 1M signal is the
  // anthropic-beta header, never the id). Case-insensitive: the CLI matches /\[1m\]/i.
  model = stripOneMillionMarker(model);
  const aliased = resolveAlias(model);
  if (aliased) return aliased;
  // Desktop 3P aliases: claude-opus-4-{code} → provider/model route key
  const desktop3p = resolveDesktop3pAlias(model);
  if (desktop3p) {
    // Native pseudo-provider returns bare slug; routed returns provider/model
    const sep = desktop3p.indexOf("/");
    if (sep > 0 && desktop3p.slice(0, sep) === "native") return desktop3p.slice(sep + 1);
    return desktop3p;
  }
  const map = cc?.modelMap ?? {};
  const exact = map[model];
  if (typeof exact === "string" && exact.length > 0) return exact;
  if (isUnresolvedDesktop3pAlias(model)) {
    const base = model.endsWith("--fast") ? model.slice(0, -"--fast".length) : model;
    // A missing date-shaped ID or an alias listed in the active Desktop profile could not
    // be established from discovery. Never guess or reroute it; report a recoverable 503.
    if (validDateAlias(base) || desktopProfileRouteForAlias(cc?.desktopProfile, base) !== null) {
      throw new DesktopModelMappingUnavailableError();
    }
    throw markProxyError(new AnthropicRequestError("Unknown Claude Desktop alias; reapply the Desktop profile from the connected hub"));
  }
  const stripped = model.replace(/-\d{8}$/, "");
  const dateless = map[stripped];
  if (typeof dateless === "string" && dateless.length > 0) return dateless;

  // Claude Code Auto Mode classifier routing (#1697). Bare classifier checks such as
  // `claude-opus-5` carry no provider, so without this they fall through to defaultProvider --
  // which may not speak Anthropic at all. Only an operator-declared target is used.
  if (isClaudeClassifierModel(model)) {
    const configured = configuredClassifierRoute(cc);
    if (configured) return configured;
  }
  return model;
}

/**
 * Decode a Claude selector that may carry the fast marker.
 *
 * The exact form is tried first, so a real model whose alias genuinely ends in the marker
 * keeps winning. Only then is the marker treated as synthetic and the bare base decoded:
 * a Desktop 3P alias is a HASH registered WITHOUT the marker, so an exact lookup can never
 * resolve a synthetic one.
 */
export function decodeClaudeFastSelector(raw: string, cc?: OcxClaudeCodeConfig): string {
  const model = stripOneMillionMarker(raw);
  const exact = resolveInboundModel(model, cc);
  if (!model.endsWith("--fast")) return exact;
  const fullMapping = cc?.modelMap?.[model];
  if (resolveAlias(model) || isKnownDesktop3pModelId(model)
    || (typeof fullMapping === "string" && fullMapping.length > 0)) return exact;
  const bare = model.slice(0, -"--fast".length);
  // A classifier fallback is not an exact match for a registered Desktop base.
  // Preserve established non-Desktop fallback behavior while decoding that base first.
  if (exact !== model && !resolveDesktop3pAlias(bare)) return exact;
  const decodedBase = resolveInboundModel(bare, cc);
  return decodedBase === bare ? exact : `${decodedBase}--fast`;
}

/** budget_tokens ladder -> Responses reasoning effort (003: real API min is 1024; never forward raw). */
export function effortForThinkingBudget(budget: number): string {
  if (budget <= 4096) return "low";
  if (budget <= 16384) return "medium";
  return "high";
}

/**
 * Adaptive-thinking wire (devlog 080): Claude Code /effort sends
 * `thinking:{type:"adaptive"}` + `output_config:{effort:"..."}` (verified by local
 * capture of claude 2.1.207 and CLIProxyAPI#1540). Forward the level verbatim when it
 * is a known Responses effort; unknown strings are dropped so downstream defaults win.
 * `persistent` reaches here only through the generated-agent effort directive; the route's
 * Persistent capability decides its wire value downstream.
 */
const OUTPUT_CONFIG_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
export function effortFromOutputConfig(outputConfig: unknown): string | undefined {
  if (!isRec(outputConfig)) return undefined;
  const effort = outputConfig.effort;
  return typeof effort === "string" && OUTPUT_CONFIG_EFFORTS.has(effort) ? effort : undefined;
}

function isFineTunedOpenAiTarget(model: string | undefined): boolean {
  if (!model) return false;
  const separator = model.lastIndexOf("/");
  return model.slice(separator + 1).startsWith("ft:");
}

export function formatFromOutputConfig(outputConfig: unknown, resolvedModel?: string): Rec | undefined {
  if (!isRec(outputConfig) || !isRec(outputConfig.format)) return undefined;
  const format = outputConfig.format;
  if (
    format.type !== "json_schema"
    || !isRec(format.schema)
    || !isAnthropicOutputSchema(format.schema)
  ) return undefined;
  // `strict` is stated rather than left to the destination's default. A schema with an optional
  // property is legal to Anthropic and a hard 400 under OpenAI strict mode ("'required' ... an
  // array including every key in properties"), which takes down every structured-output turn on
  // a route whose canonical target is unavailable. Satisfying strict by adding the missing keys
  // to `required` would change the caller's contract, so the optionality is preserved and the
  // strict claim is dropped instead.
  return {
    type: "json_schema",
    name: "response",
    schema: format.schema,
    // Strict Structured Outputs also needs an object at the root; a root anyOf/oneOf is refused.
    strict: format.schema.type === "object"
      && !Object.hasOwn(format.schema, "anyOf") && !Object.hasOwn(format.schema, "oneOf")
      && satisfiesOpenAiStrictSchema(format.schema, isFineTunedOpenAiTarget(resolvedModel)),
  };
}

/**
 * The raw Messages `json_schema` format when the shared translator cannot represent its schema.
 * Kept out of the translated body for other destinations; the Claude CLI adapter receives it
 * process-locally and refuses the request before usage admission or spawn.
 */
export function rawMessagesJsonSchemaFormat(outputConfig: unknown): OcxRequestOptions["textFormat"] | undefined {
  if (!isRec(outputConfig) || !isRec(outputConfig.format)) return undefined;
  const format = outputConfig.format;
  if (format.type !== "json_schema") return undefined;
  return {
    type: "json_schema",
    name: "response",
    ...(isRec(format.schema) ? { schema: format.schema } : {}),
  };
}

/**
 * ocx-route directive (devlog 072): injected agent-definition bodies carry
 * `<!-- ocx-route: <model> -->` because Claude Code 2.1.207 ignores custom
 * gateway ids in agent frontmatter (live-proven fallback to sonnet). The body
 * rides the subagent's system prompt, so the proxy re-routes here. Only the
 * FIRST directive wins; the scan is bounded to the system field.
 */
const OCX_ROUTE_RE = /<!--\s*ocx-route:\s*([^\s]+)\s*-->/;
const OCX_EFFORT_RE = /<!--\s*ocx-effort:\s*(low|medium|high|xhigh|max|persistent)\s*-->/;

function systemText(body: unknown): string | null {
  if (!isRec(body)) return null;
  const system = body.system;
  if (typeof system === "string") return system || null;
  if (!Array.isArray(system)) return null;
  const text = system
    .filter((b): b is Rec => isRec(b) && b.type === "text" && typeof b.text === "string")
    .map(b => b.text as string)
    .join("\n");
  return text || null;
}

export function extractOcxRouteDirective(body: unknown): string | null {
  const text = systemText(body);
  if (!text) return null;
  const match = OCX_ROUTE_RE.exec(text);
  if (!match) return null;
  // Explicit gateway selection belongs to this invocation, not the mutable saved
  // force setting. Bare Claude ids still need the legacy frontmatter fallback.
  if (isRec(body) && typeof body.model === "string") {
    const selector = stripOneMillionMarker(body.model);
    if (resolveAlias(selector) || resolveDesktop3pAlias(selector)) return body.model;
  }
  return match[1]!;
}

/**
 * Claude Code 2.1.220 collapses custom-agent frontmatter `effort: max` and
 * `effort: xhigh` into the legacy `thinking.budget_tokens` shape. Preserve the
 * exact generated-agent setting through the same trusted system-body channel as
 * ocx-route so the inbound translator can restore `output_config.effort`.
 */
export function extractOcxEffortDirective(body: unknown): NonNullable<OcxClaudeCodeConfig["subagentEffort"]> | null {
  const text = systemText(body);
  if (!text) return null;
  const match = OCX_EFFORT_RE.exec(text);
  return match ? match[1] as NonNullable<OcxClaudeCodeConfig["subagentEffort"]> : null;
}
