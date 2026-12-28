/**
 * Adapter EOF permits translation to finish. Only normal body EOF with all calls present in
 * the translated response permits custody to park. A failed bridge or a cancelled reader
 * must settle the same receipt, including cancellation after the producer has returned.
 */
export class CodexToolDelivery {
  private receipt?: { ids: readonly string[]; finish: (delivered: boolean) => void };
  private complete = false;
  private ended = false;

  readonly register = (ids: readonly string[], finish: (delivered: boolean) => void): void => {
    if (this.ended) return finish(false);
    this.receipt = { ids, finish };
  };

  translated(response: Record<string, unknown>): void {
    if (!this.receipt || !Array.isArray(response.output) || response.error) return;
    const calls = new Set(response.output.filter(item => item?.type === "function_call").map(item => item.call_id));
    this.complete = this.receipt.ids.every(id => calls.has(id));
  }

  get awaitingBodyEnd(): boolean {
    return this.complete && !this.ended;
  }

  finish(normal: boolean): void {
    if (this.ended) return;
    this.ended = true;
    this.receipt?.finish(normal && this.complete);
    this.receipt = undefined;
  }

  track(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    return new ReadableStream({
      pull: async controller => {
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            this.finish(true);
          } else {
            controller.enqueue(next.value);
          }
        } catch (error) {
          this.finish(false);
          controller.error(error);
        }
      },
      cancel: reason => {
        this.finish(false);
        return reader.cancel(reason);
      },
    }, { highWaterMark: 0 });
  }
}
