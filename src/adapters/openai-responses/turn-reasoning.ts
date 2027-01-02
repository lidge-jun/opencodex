import { createHash } from "node:crypto";

type Row = Record<string, unknown>;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
let total = 0;

const replyKey = (firstCall: string | undefined, text: string, before: string) =>
  firstCall ?? "text:" + createHash("sha256").update(JSON.stringify([before, text])).digest("base64url");

/** Encrypted reasoning never reaches the client, so its history cannot imitate it. */
export class TurnReasoning {
  private readonly items = new Map<string, Row[]>();
  private readonly issued = new Set<unknown>();
  private bytes = 0;
  private full = false;

  keep(calls: readonly string[], text: string, output: readonly Row[], before = ""): void {
    let pending: Row[] = [];
    let next = 0;
    for (const item of output) {
      if (item.type === "reasoning") {
        if (typeof item.encrypted_content === "string") pending.push(item);
        continue;
      }
      const message = item.type === "message";
      if (message && !text.trim()) continue;
      const key = message ? replyKey(calls[0], text, before) + "/text" : calls[next++];
      if (key !== undefined) this.add(key, pending);
      pending = [];
    }
  }

  private add(key: string, items: readonly Row[]): void {
    const kept = this.items.get(key) ?? [];
    for (const item of items) {
      const size = Buffer.byteLength(JSON.stringify(item));
      this.full ||= this.bytes + size > MAX_BYTES || total + size > MAX_TOTAL_BYTES;
      if (this.full) return;
      this.bytes += size;
      total += size;
      this.issued.add(item.encrypted_content);
      kept.push(item);
      this.items.set(key, kept);
    }
  }

  clear(): void {
    total -= this.bytes;
    this.bytes = 0;
    this.full = true;
    this.items.clear();
    this.issued.clear();
  }

  beforeText(firstCall: string | undefined, text: string, before: string): readonly Row[] {
    return this.items.get(replyKey(firstCall, text, before) + "/text") ?? [];
  }
  beforeCall(id: string): readonly Row[] { return this.items.get(id) ?? []; }
  owns(ciphertext: unknown): boolean { return this.issued.has(ciphertext); }
}
