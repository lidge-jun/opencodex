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
import { HOSTED_TOOL_TYPES } from "../responses/schema";
import { nativeMessagesInlineToolNames } from "../server/messages-native-tool-guard";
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

// OpenCodex or the provider runs these. A choice only they can satisfy is not a forced client tool.
// The client runs `tool_search` itself, although Responses declares it like a hosted tool.
const HOSTED_TYPES: ReadonlySet<string> = new Set(HOSTED_TOOL_TYPES.filter(type => type !== "tool_search"));

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => !!value && typeof value === "object" && !Array.isArray(value);
const isClientTool = (entry: unknown): entry is Rec => isRec(entry) && !HOSTED_TYPES.has(String(entry.type));

/** Declared tools, including inline ones, with each namespace followed by its members. */
function declaredToolEntries(body: Rec): unknown[] {
  const inline = Array.isArray(body.input) ? body.input.flatMap(item => isRec(item)
    && (item.type === "additional_tools" || item.type === "tool_search_output") && Array.isArray(item.tools) ? item.tools : []) : [];
  return [...(Array.isArray(body.tools) ? body.tools : []), ...inline]
    .flatMap(entry => isRec(entry) && entry.type === "namespace" && Array.isArray(entry.tools) ? [entry, ...entry.tools] : [entry]);
}

/** Whether one selector picks a tool the client runs. The declared type decides; a name alone does not. */
function selectsClientTool(selector: unknown, declared: readonly unknown[]): boolean {
  if (!isClientTool(selector)) return false;
  if ((selector.type !== "function" && selector.type !== "custom") || typeof selector.name !== "string") return true;
  // Only client tools live in a namespace.
  if (typeof selector.namespace === "string" && selector.namespace !== "") return true;
  if (declared.some(entry => isClientTool(entry) && entry.name === selector.name)) return true;
  // A function selector may name a declared hosted tool ("web_search"), or Anthropic's hosted advisor,
  // whose declaration is carried outside the body and may have been withheld by the spend policy.
  return selector.name !== ADVISOR_SERVER_TOOL_NAME
    && !(HOSTED_TYPES.has(selector.name) && declared.some(entry => isRec(entry) && !isClientTool(entry)));
}

/** Whether this Responses-shaped body forces one of the client's own tools. */
export function forcesClientTool(rawBody: unknown): boolean {
  if (!isRec(rawBody)) return false;
  const choice = rawBody.tool_choice;
  const declared = declaredToolEntries(rawBody);
  if (choice === "required") return declared.some(isClientTool);
  if (!isRec(choice)) return false;
  if (choice.type !== "allowed_tools") return selectsClientTool(choice, declared);
  return choice.mode === "required" && Array.isArray(choice.tools) && choice.tools.some(entry => selectsClientTool(entry, declared));
}

// Anthropic defines these tools and the client runs them. Its other typed tools run at the provider.
const ANTHROPIC_CLIENT_TOOL = /^(?:custom$|bash_|text_editor_|computer_|memory_)/;

/** Every tool a Messages body offers: the catalog, then the active declarations inside system messages. */
function messagesToolEntries(body: Readonly<Rec>): Rec[] {
  const active = nativeMessagesInlineToolNames(body);
  const named = new Map<string, Rec>();
  const unnamed: Rec[] = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRec(message) || message.role !== "system" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!isRec(block) || block.type !== "tool_addition" || !isRec(block.tool) || block.tool.type !== "tool_definition" || !isRec(block.tool.definition)) continue;
      const definition = block.tool.definition;
      if (typeof definition.name !== "string" || definition.name === "") unnamed.push(definition);
      else if (active.has(definition.name)) named.set(definition.name, definition);
    }
  }
  return [...(Array.isArray(body.tools) ? body.tools : []).filter(isRec), ...named.values(), ...unnamed];
}

/** The same question for an Anthropic Messages body. The declared type decides here too. */
export function forcesClientMessagesTool(body: Readonly<Rec>): boolean {
  const choice = body.tool_choice;
  if (!isRec(choice) || (choice.type !== "any" && choice.type !== "tool")) return false;
  const tools = messagesToolEntries(body);
  const runsAtClient = (tool: Rec) => tool.type === undefined || ANTHROPIC_CLIENT_TOOL.test(String(tool.type));
  if (choice.type === "any") return tools.some(runsAtClient);
  const named = tools.filter(tool => tool.name === choice.name);
  if (named.length > 0) return named.some(runsAtClient);
  // Not declared. Only the hosted advisor, which the spend policy
  // may have withheld, and a tool of a declared MCP server run at the provider.
  return choice.name !== ADVISOR_SERVER_TOOL_NAME && !tools.some(tool => tool.type === "mcp_toolset");
}

/** What to do with a Messages body sent without the bridge; undefined when nothing is forced. */
export function forcedMessagesToolChoiceHandling(
  body: Readonly<Rec>, modelId: string, config: Pick<OcxConfig, "protocols">, userAgent: string | null | undefined,
): ForcedToolChoiceHandling | undefined {
  return rejectsForcedToolChoice(modelId) && forcesClientMessagesTool(body) ? forcedToolChoiceHandling(config, userAgent) : undefined;
}

/**
 * The Messages body with its forced choice replaced by `auto`, for a request forwarded without the
 * bridge. A named tool becomes the only tool offered, as the Anthropic adapter does. A tool declared
 * inline cannot be singled out, so the catalog then stays as it is.
 */
export function withAutoMessagesToolChoice(body: Readonly<Rec>): Rec {
  const choice = body.tool_choice as Rec;
  return {
    ...body,
    ...(choice.type === "tool" && Array.isArray(body.tools) && body.tools.some(tool => isRec(tool) && tool.name === choice.name)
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

/**
 * Whether sending this body to this model would have to give up the forced choice. `messagesForced`
 * is the answer for the original Messages body and wins when given: translation drops tools such as
 * `bash` and turns a choice of hosted `web_fetch` into a function choice.
 */
export function claudeRejectsForcedChoice(rawBody: unknown, adapter: string, modelId: string, messagesForced?: boolean): boolean {
  return ANTHROPIC_BODY_ADAPTERS.has(adapter) && rejectsForcedToolChoice(modelId) && (messagesForced ?? forcesClientTool(rawBody));
}

export function forcedToolChoiceRefusalMessage(modelId: string): string {
  return `${modelId} does not support a forced tool_choice. Send tool_choice "auto" and ask for the tool in the prompt, `
    + 'or set protocols.forcedToolChoice to "auto" in OpenCodex to have the forced choice replaced.';
}
