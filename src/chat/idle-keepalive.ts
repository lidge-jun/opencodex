import { chunkBase, dataFrame } from "./outbound-wire";

const IDLE_CHUNK_MS = 20_000;
const COMMENT = ": opencodex heartbeat\n\n";

/**
 * Frames for a silent Chat stream. SDK parsers drop SSE comments, so a consumer that times chunks
 * also gets an empty delta after a long silence. It follows only a chunk that already opened the
 * assistant message, and it carries no role, content or tool call.
 */
export class ChatIdleKeepalive {
  private lastChunkAt?: number;

  constructor(private readonly id: string, private readonly model: string, private readonly created: number) {}

  noteChunk(): void {
    this.lastChunkAt = Date.now();
  }

  beat(): string {
    if (this.lastChunkAt === undefined || Date.now() - this.lastChunkAt < IDLE_CHUNK_MS) return COMMENT;
    this.noteChunk();
    const frame = chunkBase(this.id, this.model, this.created);
    frame.choices = [{ index: 0, delta: {}, finish_reason: null }];
    return COMMENT + dataFrame(frame);
  }
}
