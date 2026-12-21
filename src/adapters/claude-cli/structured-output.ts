import type { AdapterEvent, OcxParsedRequest } from "../../types";
import { normalizeAnthropicOutputSchema, satisfiesOpenAiStrictSchema } from "../anthropic-output-schema";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../../responses/incomplete-reason";
import { isTruncatedStopReason } from "../../responses/truncated-stop-reason";

/**
 * Schema-constrained final output on the Claude Code CLI route.
 *
 * The CLI has no verified output-schema flag in this adapter's argument set, so the caller's
 * schema is guidance staged in the private system prompt, and the adapter remains the authority:
 * it buffers final text for structured requests, parses and validates it against the original
 * Core-subset schema (or the json_object plain-object check), and releases it only after the
 * terminal result confirms a completed turn. Tool-call events still stream immediately and a
 * tool-use turn is never treated as the schema-validated final answer.
 */
export const CLAUDE_STRUCTURED_OUTPUT_LIMITS = Object.freeze({
  schemaBytes: 64 * 1024,
  schemaDepth: 24,
  schemaNodes: 2_048,
  outputBytes: 1_024 * 1024,
  outputDepth: 64,
  outputNodes: 100_000,
  validatorSteps: 200_000,
});

const CORE_SCHEMA_TYPES = new Set([
  "string", "number", "boolean", "integer", "object", "array", "null",
]);
const CORE_SCHEMA_KEYWORDS = new Set([
  "type", "title", "description", "enum", "const",
  "properties", "required", "additionalProperties", "items",
]);
const OBJECT_KEYWORDS = ["properties", "required", "additionalProperties"] as const;
const ARRAY_KEYWORDS = ["items"] as const;

export class ClaudeStructuredOutputSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeStructuredOutputSchemaError";
  }
}

export interface ClaudeStructuredOutputSpec {
  kind: "json_schema" | "json_object";
  /** Original caller schema, the authority for final validation. Absent for json_object. */
  schema?: Record<string, unknown>;
  strict: boolean;
  /** Prompt guidance staged in the private system-prompt file; never placed in argv or logs. */
  promptGuidance: string;
  validateFinalText(text: string): { ok: true } | { ok: false; message: string };
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function schemaError(message: string): ClaudeStructuredOutputSchemaError {
  return new ClaudeStructuredOutputSchemaError(`Claude Code CLI does not support this structured output schema: ${message}.`);
}

function keywordLabel(key: string): string {
  return /^[A-Za-z0-9_$-]{1,32}$/.test(key) ? ` "${key}"` : "";
}

interface SchemaWalkState {
  nodes: number;
  literalNodes: number;
}

function assertJsonLiteral(value: unknown, state: SchemaWalkState, depth: number, seen: Set<object>): void {
  if (depth > CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaDepth) {
    throw schemaError("an enum or const value nests deeper than the supported schema limit");
  }
  if (++state.literalNodes > CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaNodes) {
    throw schemaError("the schema exceeds the supported node limit");
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw schemaError("enum and const values must be valid JSON values");
    return;
  }
  if (typeof value !== "object") {
    throw schemaError("enum and const values must be valid JSON values");
  }
  if (seen.has(value)) throw schemaError("enum and const values must not contain cycles");
  if (Array.isArray(value)) {
    seen.add(value);
    for (const entry of value) assertJsonLiteral(entry, state, depth + 1, seen);
    seen.delete(value);
    return;
  }
  if (!isRecord(value)) throw schemaError("enum and const values must be valid JSON values");
  seen.add(value);
  for (const key of Object.keys(value)) assertJsonLiteral(value[key], state, depth + 1, seen);
  seen.delete(value);
}

function jsonValuesEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (depth > CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaDepth + 2) return false;
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => jsonValuesEqual(entry, right[index], depth + 1));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(key => Object.hasOwn(right, key) && jsonValuesEqual(left[key], right[key], depth + 1));
}

function validateSchemaNode(node: unknown, state: SchemaWalkState, depth: number, root: boolean): void {
  if (!isRecord(node)) throw schemaError("each schema node must be a JSON object");
  if (depth > CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaDepth) {
    throw schemaError("the schema nests deeper than the supported depth limit");
  }
  if (++state.nodes > CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaNodes) {
    throw schemaError("the schema exceeds the supported node limit");
  }
  for (const key of Object.keys(node)) {
    if (!CORE_SCHEMA_KEYWORDS.has(key)) throw schemaError(`unsupported keyword${keywordLabel(key)}`);
  }
  const type = node.type;
  if (typeof type !== "string" || !CORE_SCHEMA_TYPES.has(type)) {
    throw schemaError("each schema node must declare one supported type");
  }
  if (root && type !== "object") throw schemaError("the root schema type must be object");
  if (Object.hasOwn(node, "title") && typeof node.title !== "string") {
    throw schemaError("title must be a string");
  }
  if (Object.hasOwn(node, "description") && typeof node.description !== "string") {
    throw schemaError("description must be a string");
  }
  if (Object.hasOwn(node, "enum")) {
    const values = node.enum;
    if (!Array.isArray(values) || values.length === 0) throw schemaError("enum must be a non-empty array");
    for (const value of values) assertJsonLiteral(value, state, 0, new Set());
    for (let index = 0; index < values.length; index++) {
      for (let other = index + 1; other < values.length; other++) {
        if (jsonValuesEqual(values[index], values[other])) throw schemaError("enum values must be unique");
      }
    }
  }
  if (Object.hasOwn(node, "const")) assertJsonLiteral(node.const, state, 0, new Set());

  if (type === "object") {
    if (Object.hasOwn(node, "properties")) {
      const properties = node.properties;
      if (!isRecord(properties)) throw schemaError("properties must be an object of schema nodes");
      for (const key of Object.keys(properties)) {
        validateSchemaNode(properties[key], state, depth + 1, false);
      }
    }
    if (Object.hasOwn(node, "required")) {
      const required = node.required;
      if (!Array.isArray(required) || required.some(key => typeof key !== "string")) {
        throw schemaError("required must be an array of property names");
      }
      if (new Set(required).size !== required.length) throw schemaError("required property names must be unique");
    }
    if (Object.hasOwn(node, "additionalProperties") && node.additionalProperties !== false) {
      throw schemaError("additionalProperties supports only false");
    }
  } else {
    for (const key of OBJECT_KEYWORDS) {
      if (Object.hasOwn(node, key)) throw schemaError(`${key} is valid only on object schemas`);
    }
  }

  if (type === "array") {
    if (Object.hasOwn(node, "items")) validateSchemaNode(node.items, state, depth + 1, false);
  } else {
    for (const key of ARRAY_KEYWORDS) {
      if (Object.hasOwn(node, key)) throw schemaError(`${key} is valid only on array schemas`);
    }
  }
}

function validateSchemaStructure(schema: Record<string, unknown>): void {
  let bytes: number;
  try {
    const json = JSON.stringify(schema);
    if (typeof json !== "string") throw new Error("not JSON");
    bytes = Buffer.byteLength(json, "utf8");
  } catch {
    throw schemaError("the schema must be a JSON-serializable object");
  }
  if (bytes > CLAUDE_STRUCTURED_OUTPUT_LIMITS.schemaBytes) {
    throw schemaError("the schema exceeds the supported size limit");
  }
  validateSchemaNode(schema, { nodes: 0, literalNodes: 0 }, 0, true);
}

function matchesJsonType(value: unknown, type: string): boolean {
  switch (type) {
    case "object": return isRecord(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: return false;
  }
}

function inspectParsedShape(value: unknown): { ok: true } | { ok: false; message: string } {
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.depth > CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputDepth) {
      return { ok: false, message: "Structured output nests deeper than the supported limit." };
    }
    if (++nodes > CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputNodes) {
      return { ok: false, message: "Structured output exceeds the supported value count." };
    }
    if (Array.isArray(current.value)) {
      for (const entry of current.value) stack.push({ value: entry, depth: current.depth + 1 });
    } else if (isRecord(current.value)) {
      for (const key of Object.keys(current.value)) {
        stack.push({ value: current.value[key], depth: current.depth + 1 });
      }
    }
  }
  return { ok: true };
}

interface ValidationState {
  steps: number;
}

function validateValueAgainstSchema(
  schema: JsonRecord,
  value: unknown,
  state: ValidationState,
  depth: number,
): boolean {
  if (depth > CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputDepth) return false;
  if (++state.steps > CLAUDE_STRUCTURED_OUTPUT_LIMITS.validatorSteps) return false;
  const type = schema.type as string;
  if (!matchesJsonType(value, type)) return false;
  if (Object.hasOwn(schema, "enum")) {
    const values = schema.enum as unknown[];
    if (!values.some(entry => jsonValuesEqual(entry, value))) return false;
  }
  if (Object.hasOwn(schema, "const") && !jsonValuesEqual(schema.const, value)) return false;
  if (type === "object") {
    const object = value as JsonRecord;
    const required = schema.required as string[] | undefined;
    if (required) {
      for (const key of required) {
        if (!Object.hasOwn(object, key)) return false;
      }
    }
    const properties = schema.properties as JsonRecord | undefined;
    for (const key of Object.keys(object)) {
      if (properties !== undefined && Object.hasOwn(properties, key)) {
        if (!validateValueAgainstSchema(properties[key] as JsonRecord, object[key], state, depth + 1)) return false;
      } else if (schema.additionalProperties === false) {
        return false;
      }
    }
  } else if (type === "array" && Object.hasOwn(schema, "items")) {
    const items = schema.items as JsonRecord;
    for (const entry of value as unknown[]) {
      if (!validateValueAgainstSchema(items, entry, state, depth + 1)) return false;
    }
  }
  return true;
}

function validateJsonSchemaText(schema: Record<string, unknown>, text: string): { ok: true } | { ok: false; message: string } {
  if (Buffer.byteLength(text, "utf8") > CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes) {
    return { ok: false, message: "Structured output exceeds the supported size limit." };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: "Structured output is not valid JSON." };
  }
  const shape = inspectParsedShape(value);
  if (!shape.ok) return shape;
  if (!validateValueAgainstSchema(schema, value, { steps: 0 }, 0)) {
    return { ok: false, message: "Structured output does not conform to the requested JSON schema." };
  }
  return { ok: true };
}

function validateJsonObjectText(text: string): { ok: true } | { ok: false; message: string } {
  if (Buffer.byteLength(text, "utf8") > CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes) {
    return { ok: false, message: "Structured output exceeds the supported size limit." };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: "Structured output is not valid JSON." };
  }
  if (!isRecord(value)) return { ok: false, message: "Structured output must be a JSON object." };
  const shape = inspectParsedShape(value);
  if (!shape.ok) return shape;
  return { ok: true };
}

/**
 * Validate one generated instance against an already-admitted Core schema.
 * Exported for generated-instance contract tests; production consumes it through the spec.
 */
export function validateClaudeCoreInstance(schema: Record<string, unknown>, value: unknown): boolean {
  validateSchemaStructure(schema);
  const shape = inspectParsedShape(value);
  return shape.ok && validateValueAgainstSchema(schema, value, { steps: 0 }, 0);
}

function buildGuidance(format: NonNullable<OcxParsedRequest["options"]["textFormat"]>, schema?: Record<string, unknown>): string {
  if (format.type === "json_object") {
    return "[Structured output contract] The caller requires this turn's final answer as one valid JSON object. "
      + "Return only the JSON object, without Markdown fences or prose outside it. "
      + "When tools are supplied, call only the listed tools and use their returned results; the final answer must still be that JSON object.";
  }
  const normalized = normalizeAnthropicOutputSchema(schema!);
  const name = format.name ? ` (${format.name})` : "";
  const description = format.description ? `\nFormat description: ${format.description}` : "";
  return `[Structured output contract] The caller requires this turn's final answer as JSON${name} conforming to this JSON Schema:${description}\n${JSON.stringify(normalized)}\n`
    + "Return only the JSON value as the final answer, without Markdown fences or prose outside it. "
    + "When tools are supplied, call only the listed tools and use their returned results; the final answer after those tool results must still conform to this schema.";
}

/**
 * Preflight structured-output admission for one Claude CLI request.
 * Returns undefined for ordinary turns, throws ClaudeStructuredOutputSchemaError for a refusal
 * that must happen before usage admission or CLI spawn, and otherwise returns the contract.
 */
export function prepareClaudeStructuredOutput(parsed: OcxParsedRequest): ClaudeStructuredOutputSpec | undefined {
  const droppedMessagesFormat = !parsed.options.textFormat
    && parsed._droppedMessagesJsonSchemaFormat?.type === "json_schema"
    ? parsed._droppedMessagesJsonSchemaFormat
    : undefined;
  const format = parsed.options.textFormat ?? droppedMessagesFormat;
  if (!format) return undefined;
  if (format.type === "json_object") {
    return {
      kind: "json_object",
      strict: false,
      promptGuidance: buildGuidance(format),
      validateFinalText: validateJsonObjectText,
    };
  }
  if (format.type !== "json_schema") return undefined;
  if (!format.schema || !isRecord(format.schema)) {
    throw new ClaudeStructuredOutputSchemaError(
      "Claude Code CLI does not support this structured output schema: text.format json_schema requires a schema object.",
    );
  }
  const schema = format.schema;
  validateSchemaStructure(schema);
  const strict = format.strict === true;
  if (strict && !satisfiesOpenAiStrictSchema(schema)) {
    throw new ClaudeStructuredOutputSchemaError(
      "Claude Code CLI does not support this structured output schema: strict mode requires every object to declare properties, required and additionalProperties: false.",
    );
  }
  if (droppedMessagesFormat !== undefined) {
    throw new ClaudeStructuredOutputSchemaError(
      "Claude Code CLI does not support this structured output schema: the Messages output_config.format schema is not representable.",
    );
  }
  return {
    kind: "json_schema",
    schema,
    strict,
    promptGuidance: buildGuidance(format, schema),
    validateFinalText: (text: string) => validateJsonSchemaText(schema, text),
  };
}

const NON_CONFORMING_MESSAGE = "The provider's final output did not conform to the requested structured output format.";

/**
 * Adapter-boundary guard for structured requests. Buffers final text until validation succeeds;
 * tool calls are released immediately, and a tool-use or truncated turn never validates buffered
 * text as a final structured answer.
 */
export function createClaudeStructuredOutputEmitter(
  spec: ClaudeStructuredOutputSpec,
  emit: (event: AdapterEvent) => void,
): { emit(event: AdapterEvent): void; finish(): void } {
  let buffer: Array<Extract<AdapterEvent, { type: "text_delta" }>> = [];
  let bufferedBytes = 0;
  let outputOverflow = false;
  let buffering = true;
  let settled = false;

  const release = (): void => {
    buffer = [];
    bufferedBytes = 0;
  };
  const flush = (): void => {
    for (const event of buffer) emit(event);
    release();
  };
  const nonConforming = (usage?: Extract<AdapterEvent, { type: "done" }>["usage"]): void => {
    release();
    settled = true;
    emit({
      type: "incomplete",
      reason: STRUCTURED_OUTPUT_NOT_CONFORMING_REASON,
      message: NON_CONFORMING_MESSAGE,
      retryable: false,
      ...(usage ? { usage } : {}),
    });
  };

  return {
    emit(event: AdapterEvent): void {
      if (settled) {
        if (event.type === "text_delta" || event.type === "done" || event.type === "error" || event.type === "incomplete") return;
        emit(event);
        return;
      }
      if (event.type === "text_delta") {
        if (!buffering) {
          emit(event);
          return;
        }
        const bytes = Buffer.byteLength(event.text, "utf8");
        if (outputOverflow) {
          if (event.text.length > 0) emit({ type: "heartbeat", replayUnsafe: true });
          return;
        }
        if (bufferedBytes + bytes > CLAUDE_STRUCTURED_OUTPUT_LIMITS.outputBytes) {
          outputOverflow = true;
          release();
          if (event.text.length > 0) emit({ type: "heartbeat", replayUnsafe: true });
          return;
        }
        buffer.push(event);
        bufferedBytes += bytes;
        if (event.text.length > 0) emit({ type: "heartbeat", replayUnsafe: true });
        return;
      }
      if (event.type === "tool_call_start") {
        if (buffering) {
          flush();
          buffering = false;
        }
        emit(event);
        return;
      }
      if (event.type === "done") {
        if (!buffering) {
          if (outputOverflow) {
            nonConforming(event.usage);
            return;
          }
          settled = true;
          emit(event);
          return;
        }
        if (event.stopReason === "tool_use" || event.endTurn === false) {
          if (outputOverflow) {
            nonConforming(event.usage);
            return;
          }
          flush();
          settled = true;
          emit(event);
          return;
        }
        if (isTruncatedStopReason(event.stopReason)) {
          release();
          settled = true;
          emit(event);
          return;
        }
        if (outputOverflow) {
          nonConforming(event.usage);
          return;
        }
        const validation = spec.validateFinalText(buffer.map(entry => entry.text).join(""));
        if (!validation.ok) {
          nonConforming(event.usage);
          return;
        }
        flush();
        settled = true;
        emit(event);
        return;
      }
      if (event.type === "incomplete" || event.type === "error") {
        release();
        settled = true;
        emit(event);
        return;
      }
      emit(event);
    },
    finish(): void {
      release();
    },
  };
}
