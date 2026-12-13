/** A local no-send refusal: the caller can explicitly supply the full history. */
export class ContinuationReplayRequiredError extends Error {
  constructor() {
    super("To preserve the current instructions, resend the complete conversation without previous_response_id.");
    this.name = "ContinuationReplayRequiredError";
  }
}
