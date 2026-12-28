/** Sequence is authoritative for ties. Wall time is used separately for HTTP Date checks. */
export class Timeline {
  readonly events: { name: string; seq: number; tMonoNs: number }[] = [];
  mark(name: string) {
    const event = { name, seq: this.events.length, tMonoNs: Bun.nanoseconds() };
    this.events.push(event);
    return event;
  }
  check(pairs: [string, string][]) {
    for (const [before, after] of pairs) {
      const a = this.events.find(event => event.name === before);
      const b = this.events.find(event => event.name === after);
      if (!a || !b || a.seq >= b.seq) throw new Error("Expected " + before + " before " + after);
    }
  }
}
