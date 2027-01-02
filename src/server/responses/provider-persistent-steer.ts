/** A disconnect alone never issues a request or restores a permission to act. */
import { historyHash } from "./provider-persistent-history";
import { outputHash, replayItem } from "./provider-persistent-summary";
import { newUserInput, type WindowProof } from "./provider-persistent-context";

export const RESPONSE_CANCELLED = "websocket turn cancelled by the client";

type Row = Record<string, unknown>;
const row = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);
const tag = "internal_chat_message_metadata_passthrough";
const turnText = (item: Row) => Array.isArray(item.content) && item.content.length === 1
  && item.content[0]?.type === "input_text" && typeof item.content[0].text === "string"
  && !!item.content[0].text.trim() && Object.keys(item.content[0]).every(k => k === "type" || k === "text");

const keys = ["id", "type", "role", "content", tag];

const clockNote = (item: unknown) => row(item) && item.type === "message" && item.role === "developer" && turnText(item)
  && Object.keys(item).every(k => keys.includes(k))
  && /^<current_time_reminder>[^<>]{1,200}<\/current_time_reminder>$/.test((item.content as Row[])[0]!.text as string);

const MAX_ITEMS = 256;

export class ReviewDelivery {
  private readonly metadata: string;
  private readonly tagged: boolean;
  private readonly prefixes = [""];
  private ended = false;
  private resuming = false;
  private progress = false;

  constructor(input: unknown[], md: Readonly<Row>) {
    const user = input.findLast(item => row(item) && item.role === "user");
    this.tagged = row(user) && user[tag] !== undefined;
    this.metadata = historyHash(md);
  }

  resume() { this.resuming = true; }

  note(item: unknown) {
    if (this.ended) return;
    const commentary = this.resuming && !this.progress && row(item) && item.type === "message" && item.role === "assistant"
      && item.status === "completed" && item.phase === "commentary";
    if (commentary) this.progress = true;
    else if (!row(item) || item.type !== "reasoning" || this.prefixes.length > MAX_ITEMS) { this.ended = true; return; }
    this.prefixes.push(historyHash([this.prefixes.at(-1), outputHash([item])]));
  }

  matches(input: unknown[], previous: WindowProof, md: Readonly<Row>, now: number) {
    const offset = previous.count;
    if (!offset) return false;
    const end = input.length - (clockNote(input.at(-1)) ? 2 : 1);
    const count = end - offset;
    const expected = this.prefixes[count];
    if (expected === undefined || this.metadata !== historyHash(md)
      || historyHash(input.slice(0, offset)) !== previous.prefix) return false;
    const user = input[end];
    if (!row(user) || user.type !== "message" || !newUserInput(user) || !turnText(user)
      || Object.keys(user).some(k => !keys.includes(k))
      || typeof user.id !== "string" || !/^msg_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(user.id)
      || input.slice(0, end).some(item => row(item) && item.id === user.id)) return false;
    const created = parseInt(user.id.slice(4, 17).replace("-", ""), 16);
    if (typeof md.turn_started_at_unix_ms !== "number" || created < md.turn_started_at_unix_ms || created > now + 5000) return false;
    const meta = user[tag];
    if (this.tagged ? !row(meta) || meta.turn_id !== md.turn_id
      || !Array.isArray(meta.content_item_kinds) || meta.content_item_kinds.length !== 1 || meta.content_item_kinds[0] !== "user.text"
      || Object.keys(meta).some(k => !["turn_id", "content_item_kinds", "create_time"].includes(k))
      || meta.create_time !== undefined && typeof meta.create_time !== "number" : meta !== undefined) return false;
    let actual = "";
    const turn = historyHash(md.turn_id);
    for (const item of input.slice(offset, end)) {
      if (!row(item) || item.type !== "reasoning" && item.type !== "message" || this.tagged !== (item[tag] !== undefined)) return false;
      actual = historyHash([actual, outputHash([replayItem(item, turn)])]);
    }
    return actual === expected;
  }
}
