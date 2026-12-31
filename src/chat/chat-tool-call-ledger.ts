import type { TranslatorBudget } from "../lib/translator-budget";
import { normalizedClientExtraContent } from "../responses/provider-opaque-metadata";
import { appendedUtf8Bytes, toolCallId, type Rec } from "./outbound-wire";

interface StreamCall {
  id?: string;
  name?: string;
  arguments?: string;
  argumentBytes: number;
  emitted?: boolean;
}

export class ChatToolCallLedger {
  private readonly byCallId = new Map<string, number>();
  private readonly byItemId = new Map<string, number>();
  private readonly calls = new Map<number, StreamCall>();
  private nextIndex = 0;
  sawToolUse = false;

  constructor(
    private readonly budget: TranslatorBudget,
    private readonly ensureRole: () => void,
    private readonly emitDelta: (delta: Rec) => void,
  ) {}

  private call(index: number): StreamCall {
    let call = this.calls.get(index);
    if (!call) {
      call = { argumentBytes: 0 };
      this.calls.set(index, call);
    }
    return call;
  }

  private setArguments(call: StreamCall, value: string, append = false): void {
    if (!append && call.arguments === value) return;
    const previous = call.arguments ?? "";
    const bytes = append ? appendedUtf8Bytes(previous, call.argumentBytes, value) : Buffer.byteLength(value);
    const scope = { kind: "tool_args" as const, ...(call.id ? { callId: call.id } : {}) };
    const reservation = this.budget.reserveTransient(bytes, scope);
    try {
      call.arguments = append ? previous + value : value;
      reservation.commitRetained();
      this.budget.releaseRetained(call.argumentBytes, scope);
      call.argumentBytes = bytes;
    } catch (error) {
      reservation.release();
      throw error;
    }
  }

  private finalize(call: StreamCall, item: Rec): void {
    if (typeof item.name === "string" && item.name) call.name = item.name;
    // Empty final snapshots must not erase streamed arguments.
    const args = typeof item.arguments === "string" && item.arguments ? item.arguments : call.arguments ?? "";
    this.setArguments(call, args);
  }

  added(item: Rec): void {
    this.ensureRole();
    this.sawToolUse = true;
    const id = typeof item.call_id === "string" ? item.call_id : toolCallId();
    const index = this.byCallId.get(id) ?? this.nextIndex++;
    this.byCallId.set(id, index);
    const call = this.call(index);
    call.id = id;
    if (typeof item.id === "string") this.byItemId.set(item.id, index);
    if (typeof item.name === "string" && item.name) call.name = item.name;
    this.budget.openCall(id);
    if (call.arguments === undefined) {
      this.setArguments(call, typeof item.arguments === "string" ? item.arguments : "");
    }
  }

  private itemIndex(id: unknown): number | undefined {
    return typeof id === "string" && id ? this.byItemId.get(id) : undefined;
  }

  argumentDelta(data: Rec): void {
    if (typeof data.delta !== "string" || !data.delta) return;
    const index = this.itemIndex(data.item_id) ?? Math.max(0, this.nextIndex - 1);
    this.ensureRole();
    this.setArguments(this.call(index), data.delta, true);
  }

  argumentsDone(data: Rec): void {
    const index = this.itemIndex(data.item_id);
    if (index === undefined) return;
    this.sawToolUse = true;
    this.finalize(this.call(index), data);
  }

  done(item: Rec): void {
    this.sawToolUse = true;
    const id = typeof item.call_id === "string" ? item.call_id : "";
    if (!id) return;
    const index = this.byCallId.get(id) ?? this.itemIndex(item.id) ?? this.nextIndex++;
    this.byCallId.set(id, index);
    const call = this.call(index);
    call.id = id;
    this.budget.openCall(id);
    if (typeof item.id === "string" && item.id) this.byItemId.set(item.id, index);
    this.finalize(call, item);
    this.emit(index, call, item.extra_content);
  }

  private emit(index: number, call: StreamCall, extra?: unknown): void {
    // Chat deltas are append-only. Send one complete call even when the provider
    // supplied both incremental arguments and a final output item.
    if (!call.id || call.emitted) return;
    call.emitted = true;
    this.ensureRole();
    this.emitDelta({
      tool_calls: [{
        index,
        id: call.id,
        type: "function",
        function: { name: call.name ?? "", arguments: call.arguments ?? "" },
        ...(normalizedClientExtraContent(extra) ?? {}),
      }],
    });
  }

  flush(): void {
    for (const [index, call] of [...this.calls.entries()].sort(([a], [b]) => a - b)) this.emit(index, call);
  }

  close(): void {
    for (const id of this.byCallId.keys()) this.budget.closeCall(id);
  }
}
