//! Wire limits the usage types enforce.

/// u64 counters on the wire (seq, cardSeq, generation, sizes, offsets, durations, token counts)
/// stay at or below this so JavaScript numbers are exact. Generated JSON Schemas carry it as
/// `maximum` on every `uint64`.
pub const MAX_SAFE_WIRE_INTEGER: u64 = (1 << 53) - 1;
