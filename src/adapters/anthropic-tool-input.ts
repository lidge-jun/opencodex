import { appendedUtf8Bytes } from "../chat/outbound";
import type { TranslatorBudget } from "../lib/translator-budget";

export class StreamedToolInput {
  id = "";
  json = "";
  private bytes = 0;
  /** Last code unit of the last non-empty fragment. Reading the end of the growing string itself would flatten it on every delta. */
  private tail = "";

  constructor(private readonly budget: TranslatorBudget) {}

  open(id: string): void {
    this.reset(id);
    this.budget.openCall(id);
  }

  append(fragment: string): void {
    const scope = { kind: "tool_args", callId: this.id } as const;
    const previousBytes = this.bytes;
    const nextBytes = appendedUtf8Bytes(this.tail, previousBytes, fragment);
    const reservation = this.budget.reserveTransient(nextBytes, scope);
    try {
      this.json += fragment;
      reservation.commitRetained();
      this.budget.releaseRetained(previousBytes, scope);
      this.bytes = nextBytes;
      if (fragment) this.tail = fragment.charAt(fragment.length - 1);
    } catch (error) {
      reservation.release();
      throw error;
    }
  }

  close(): void {
    this.budget.closeCall(this.id);
    this.reset("");
  }

  abandon(): void { if (this.id) this.budget.closeCall(this.id); }

  private reset(id: string): void {
    this.id = id;
    this.json = "";
    this.bytes = 0;
    this.tail = "";
  }
}
