export function completedNoCall(model: string, text: string): Record<string, unknown> {
  return {
    id: `resp-${model}`,
    object: "response",
    status: "completed",
    model,
    output: [{
      id: "msg_a",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}

/** A completed buffered Responses body whose only output item is a tool call. */
export function completedWithCall(
  model: string,
  name: string,
  itemType: "function_call" | "custom_tool_call" = "function_call",
): Record<string, unknown> {
  return {
    id: `resp-call-${model}`,
    object: "response",
    status: "completed",
    model,
    output: [{
      id: `call_${model}`, type: itemType, name, call_id: `call_${model}`,
      ...(itemType === "custom_tool_call" ? { input: "*** Begin Patch\n*** End Patch" } : { arguments: "{}" }),
    }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}

/** A completed buffered Responses body whose only output item is a hosted-tool call. */
export function completedWithHostedCall(model: string, itemType: string): Record<string, unknown> {
  return {
    id: `resp-hosted-${model}`,
    object: "response",
    status: "completed",
    model,
    output: [{ id: `hs_${model}`, type: itemType, status: "completed" }],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}
