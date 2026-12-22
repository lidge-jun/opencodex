/**
 * What to do with a forced `tool_choice` on a Claude model that rejects one (#10009).
 *
 * The models are listed once, in `rejectsForcedToolChoice` (src/adapters/anthropic-model-contract.ts).
 * By default the request is refused before any send. `auto` replaces the forced choice when the
 * operator set `protocols.forcedToolChoice` to "auto", or, with no setting, for OpenCode 1.x.
 * An explicit setting wins in both directions.
 *
 * The User-Agent decides only this. It never reaches authentication, routing or limits.
 */
import { rejectsForcedToolChoice } from "../adapters/anthropic-model-contract";
import { ADVISOR_SERVER_TOOL_NAME } from "../adapters/anthropic/advisor-tool";
import type { OcxConfig } from "../types";
import type { ProtocolReasonCode } from "./contract";
import { resolveProtocolSettings } from "./settings";

export type ForcedToolChoiceHandling =
  | { action: "refuse" }
  | { action: "auto"; reason: Extract<ProtocolReasonCode, "forced-tool-choice-auto-by-setting" | "forced-tool-choice-auto-for-opencode-1"> };

/**
 * OpenCode 1.x forces a tool on every structured-output step and does not retry after a 400;
 * OpenCode 2.x does. Remove this exception once 1.x is no longer what `npm install opencode-ai`
 * installs (checked 2026-12-22: 1.19.6 is still npm "latest").
 */
const OPENCODE_1 = /^opencode\/1(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.+-]+)?(?:\s|$)/;

export function isOpenCode1UserAgent(userAgent: string | null | undefined): boolean {
  return typeof userAgent === "string" && OPENCODE_1.test(userAgent);
}

export function forcedToolChoiceHandling(
  config: Pick<OcxConfig, "protocols">,
  userAgent: string | null | undefined,
): ForcedToolChoiceHandling {
  const setting = resolveProtocolSettings(config).forcedToolChoice;
  if (setting === "auto") return { action: "auto", reason: "forced-tool-choice-auto-by-setting" };
  if (setting === "refuse") return { action: "refuse" };
  return isOpenCode1UserAgent(userAgent)
    ? { action: "auto", reason: "forced-tool-choice-auto-for-opencode-1" }
    : { action: "refuse" };
}

// OpenCodex runs these itself, or drops them on the Anthropic wire. A choice only they can satisfy
// never reaches Claude as the caller's forced choice, so there is nothing to refuse.
const HOSTED_TOOL_TYPES = new Set([
  "web_search", "web_search_preview", "file_search", "computer_use_preview", "computer_use",
  "code_interpreter", "image_generation", "image_gen", "video_read",
]);

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => !!value && typeof value === "object" && !Array.isArray(value);

function declaredToolEntries(body: Rec): unknown[] {
  const inline = Array.isArray(body.input) ? body.input.flatMap(item => isRec(item)
    && (item.type === "additional_tools" || item.type === "tool_search_output") && Array.isArray(item.tools) ? item.tools : []) : [];
  return [...(Array.isArray(body.tools) ? body.tools : []), ...inline];
}

/** Whether this Responses-shaped body forces one of the client's own tools. */
export function forcesClientTool(rawBody: unknown): boolean {
  if (!isRec(rawBody)) return false;
  const choice = rawBody.tool_choice;
  const isClientTool = (entry: unknown) => isRec(entry) && !HOSTED_TOOL_TYPES.has(String(entry.type));
  if (choice === "required") return declaredToolEntries(rawBody).some(isClientTool);
  if (!isRec(choice)) return false;
  if (choice.type === "allowed_tools") {
    return choice.mode === "required" && Array.isArray(choice.tools) && choice.tools.some(isClientTool);
  }
  if ((choice.type !== "function" && choice.type !== "custom") || typeof choice.name !== "string" || choice.name.trim() === "") return false;
  const declared = declaredToolEntries(rawBody);
  if (declared.some(entry => isClientTool(entry) && (entry as Rec).name === choice.name)) return true;
  // A function choice may name a declared hosted tool ("web_search"), or Anthropic's hosted advisor,
  // whose declaration is carried outside the body and may have been withheld by the spend policy.
  return choice.name !== ADVISOR_SERVER_TOOL_NAME
    && !(HOSTED_TOOL_TYPES.has(choice.name) && declared.some(entry => isRec(entry) && !isClientTool(entry)));
}

/** The same question for an Anthropic Messages body, where a typed tool runs at the provider. */
export function forcesClientMessagesTool(body: Readonly<Rec>): boolean {
  const choice = body.tool_choice;
  if (!isRec(choice) || (choice.type !== "any" && choice.type !== "tool")) return false;
  const tools = Array.isArray(body.tools) ? body.tools : [];
  return tools.some(tool => isRec(tool) && (tool.type === undefined || tool.type === "custom")
    && (choice.type === "any" || tool.name === choice.name));
}

/**
 * The Messages body with its forced choice replaced by `auto`, for a request forwarded without the
 * bridge. A named tool becomes the only tool offered, as the Anthropic adapter does.
 */
export function withAutoMessagesToolChoice(body: Readonly<Rec>): Rec {
  const choice = body.tool_choice as Rec;
  return {
    ...body,
    ...(choice.type === "tool" && Array.isArray(body.tools)
      ? { tools: body.tools.filter(tool => isRec(tool) && tool.name === choice.name) } : {}),
    tool_choice: { type: "auto", ...(choice.disable_parallel_tool_use === true ? { disable_parallel_tool_use: true } : {}) },
  };
}

/** A compaction turn: its summary never runs tools, whatever the caller chose. */
export function carriesCompactionTrigger(rawBody: unknown): boolean {
  return isRec(rawBody) && Array.isArray(rawBody.input) && rawBody.input.some(item => isRec(item) && item.type === "compaction_trigger");
}

// Adapters whose Claude requests are built by the Anthropic adapter, which would send "auto".
const ANTHROPIC_BODY_ADAPTERS = new Set(["anthropic", "zed"]);

/** Whether sending this body to this model would have to give up the forced choice. */
export function claudeRejectsForcedChoice(rawBody: unknown, adapter: string, modelId: string): boolean {
  return ANTHROPIC_BODY_ADAPTERS.has(adapter) && rejectsForcedToolChoice(modelId) && forcesClientTool(rawBody);
}

export function forcedToolChoiceRefusalMessage(modelId: string): string {
  return `${modelId} does not support a forced tool_choice. Send tool_choice "auto" and ask for the tool in the prompt, `
    + 'or set protocols.forcedToolChoice to "auto" in OpenCodex to have the forced choice replaced.';
}
