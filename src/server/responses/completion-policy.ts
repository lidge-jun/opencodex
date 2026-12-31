import type { ResponsesRequestContext } from "./core-options";
import type { ResponsesSidecarAuth } from "./request-sidecar-auth";
import { emptyCompletionRetryEnabled } from "./empty-completion-guard";

export function createResponsesCompletionPolicy(
  requestContext: Pick<ResponsesRequestContext, "config" | "options">,
  sidecarState: Pick<ResponsesSidecarAuth, "routedCompaction">,
) {
  const { config, options } = requestContext;
  const { routedCompaction } = sidecarState;

  // Empty-completion guard: a 200 that completes with no output text and no tool call is a failure
  // the client cannot see — it silently records the turn as done.
  const emptyCompletionGuardEnabled =
    emptyCompletionRetryEnabled(config)
    && !options.comboAttempt
    && !routedCompaction;

  return {
    emptyCompletionGuardEnabled,
  };
}

export type ResponsesCompletionPolicy = Exclude<ReturnType<typeof createResponsesCompletionPolicy>, Response>;
