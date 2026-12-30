export const MESSAGE_THREAD_UNSUPPORTED_ERROR_CODE = "thread_unsupported_request";

export function carriesMessageThread(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const thread = (body as Record<string, unknown>).thread;
  return thread !== null && typeof thread === "object" && !Array.isArray(thread);
}

export function messageThreadUnsupportedResponse(reason: "translated" | "named-tool" = "translated"): Response {
  return new Response(JSON.stringify({
    type: "error",
    error: {
      type: "invalid_request_error",
      message: reason === "named-tool"
        ? "Resend the full conversation and tools without a thread to use automatic selection for a named tool."
        : "message threads are not supported on translated routes",
      details: { error_code: MESSAGE_THREAD_UNSUPPORTED_ERROR_CODE },
    },
  }), { status: 400, headers: { "Content-Type": "application/json" } });
}
