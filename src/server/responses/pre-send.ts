import { isBunTestFileProcess } from "../../lib/test-home-guard";

export type EditStage = "up.edit.history" | "up.edit.pairing" | "up.edit.destination"
  | "up.edit.tools" | "up.edit.compaction" | "up.edit.finalize";

/** Trusted in-process observers for one isolated synthetic run. Only the test harness projects records. */
interface PreSendObserver {
  edit(stage: EditStage, body: unknown, buildHeaders?: object): void;
  dispatched(buildHeaders: object): void;
  captureDispatch(receipt: () => void): object | undefined;
  /** Snapshot before executor entry. Confirm only when the transport returns a response. */
  upstream(target: string, method: string, headers: Headers, body: BodyInit | null | undefined, build: object | undefined): () => void;
  client(response: Response): Response;
}

// A live binding keeps the disabled path to a null check, even inside the serializer.
export let preSend: PreSendObserver | undefined;

export function installPreSendForTests(observer: PreSendObserver): () => void {
  if (!isBunTestFileProcess()) throw new Error("Pre-send observation requires a Bun test");
  if (preSend) throw new Error("Pre-send observation is already active");
  preSend = observer;
  return () => { if (preSend === observer) preSend = undefined; };
}
