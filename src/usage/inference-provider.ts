/** The inference provider behind a gateway. */
import { sanitizeLogMetadataString } from "../lib/redact";

/** Optional log field shared by the live request context, the in-memory row and the durable row. */
export interface InferenceProviderFields {
  /** Inference provider the gateway reported for this request, bounded and secret-masked. */
  inferenceProvider?: string;
}

/** Only a nonblank string is an observation. The value is control-free, masked and bounded to 64 characters. */
export function boundedInferenceProvider(value: unknown): string | undefined {
  return sanitizeLogMetadataString(value);
}

/** Spread-ready projection that omits the field when it is absent or unusable. */
export function inferenceProviderField(source: InferenceProviderFields | undefined): InferenceProviderFields {
  const inferenceProvider = boundedInferenceProvider(source?.inferenceProvider);
  return inferenceProvider ? { inferenceProvider } : {};
}

/** Response-side observer an adapter feeds with the gateway's `provider` value. */
export interface InferenceProviderObserver {
  observeInferenceProvider(value: unknown): void;
  bindInferenceProviderSink(sink: (inferenceProvider: string) => void): void;
}

export function createInferenceProviderObserver(): InferenceProviderObserver {
  let observed: string | undefined;
  let sink: ((inferenceProvider: string) => void) | undefined;
  let bound = false;
  return {
    observeInferenceProvider(value: unknown) {
      const inferenceProvider = boundedInferenceProvider(value);
      if (!inferenceProvider || inferenceProvider === observed) return;
      observed = inferenceProvider;
      sink?.(inferenceProvider);
    },
    bindInferenceProviderSink(next: (inferenceProvider: string) => void) {
      sink = next;
      // The first binding may catch up on an observation that predates it. Every later binding is
      // another physical send reusing the same serialized request (an empty-completion retry), and
      // that send must not inherit what the previous response said.
      if (bound) observed = undefined;
      else if (observed) next(observed);
      bound = true;
    },
  };
}
