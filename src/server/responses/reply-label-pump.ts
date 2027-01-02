export type Sink = { enqueue(chunk: Uint8Array): void };
export type Stage = {
  transform(chunk: Uint8Array, c: Sink): void;
  flush(c: Sink): void;
  release(c: Sink): void;
  stop(): void;
  holding?(): boolean;
};

export function pump(source: ReadableStream<Uint8Array>, stage: Stage) {
  const reader = source.getReader();
  let failure: { error: unknown } | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (failure) return c.error(failure.error);
      let wrote = false;
      const sink: Sink = {
        enqueue(chunk) {
          wrote = true;
          c.enqueue(chunk);
        },
      };
      while (!wrote || stage.holding?.()) {
        let step;
        try {
          step = await reader.read();
        } catch (error) {
          stage.release(sink);
          if (wrote) failure = { error };
          else c.error(error);
          return;
        }
        if (step.done) {
          stage.flush(sink);
          return c.close();
        }
        stage.transform(step.value, sink);
      }
    },
    cancel(reason) {
      stage.stop();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}
