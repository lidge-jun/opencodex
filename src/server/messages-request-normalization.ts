import { markProxyError } from "../lib/client-error-body";
import { createToolCallIdAllocator } from "../adapters/tool-call-id";
import { AnthropicRequestError, isRec, type Rec } from "../claude/inbound-records";

export function sanitizePassthroughToolCallIds(messages: unknown[]): void {
  const blocks: Rec[] = [];
  for (const message of messages) {
    if (!isRec(message) || !Array.isArray(message.content)) continue;
    for (const block of message.content) if (isRec(block)) blocks.push(block);
  }
  const fieldOf = (block: Rec): "id" | "tool_use_id" | undefined => {
    if (typeof block.type !== "string") return undefined;
    if (block.type.endsWith("tool_use")) return "id";
    if (block.type.endsWith("tool_result")) return "tool_use_id";
    return undefined;
  };
  const callIds = createToolCallIdAllocator();
  for (const block of blocks) {
    const field = fieldOf(block);
    if (field && typeof block[field] === "string") callIds.reserve(block[field] as string);
  }
  for (const block of blocks) {
    const field = fieldOf(block);
    if (!field || typeof block[field] !== "string") continue;
    const wire = callIds.allocate(block[field] as string);
    if (wire === undefined) throw markProxyError(new AnthropicRequestError(field === "id" ? "tool_use block has an empty id" : "tool_result block has an empty tool_use_id"));
    block[field] = wire;
  }
}

const CACHE_SCOPE_MAX_DEPTH = 16;
/** Tool inputs, schemas and examples are caller data, not cache breakpoints. */
const isCacheScopeDataKey = (key: string): boolean => key === "cache_control" || key === "input"
  || key === "input_schema" || key === "input_examples";

// Global breakpoints must precede narrower ones in tool, system, message and top-level order.
export function normalizeNativeCacheControlScope(body: Rec): boolean {
  let seenNarrower = false;
  let modified = false;
  const handleBreakpoint = (container: Rec): void => {
    const cc = container.cache_control;
    if (!isRec(cc) || typeof cc.type !== "string" || cc.type.trim() === "") return;
    if (cc.scope !== "global") {
      seenNarrower = true;
      return;
    }
    if (!seenNarrower) return;
    const { scope: _dropped, ...rest } = cc;
    container.cache_control = rest;
    modified = true;
  };
  const visit = (node: unknown, depth: number): void => {
    if (depth > CACHE_SCOPE_MAX_DEPTH) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (!isRec(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "source") {
        // Document content sources carry nested content blocks that may hold cache breakpoints;
        // binary/opaque sources (base64, url, file) are data only.
        if (isRec(value) && value.type === "content" && Array.isArray(value.content)) {
          visit(value.content, depth + 1);
        }
        continue;
      }
      if (!isCacheScopeDataKey(key) && (Array.isArray(value) || isRec(value))) visit(value, depth + 1);
    }
    handleBreakpoint(node);
  };
  visit(body.tools, 0);
  visit(body.system, 0);
  visit(body.messages, 0);
  handleBreakpoint(body);
  return modified;
}
