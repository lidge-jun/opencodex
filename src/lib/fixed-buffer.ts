/**
 * A buffer whose address stays the same for its whole life, for memory that Windows uses after a call has returned or
 * whose address is taken only once. Bun can move a small one from Buffer.alloc when code that writes to it gets
 * optimized, and an address taken before that then leads to freed memory. The owner still has to keep it referenced.
 */
export function fixedBuffer(bytes: number): Buffer { return Buffer.from(new ArrayBuffer(bytes)); }
